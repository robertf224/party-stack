import { immutableDefinition, objectTypeId } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Effect, Schema } from "effect";
import { ontologyDefinitionSignature } from "../definition.js";
import { configurationError, DefinitionMismatch, OntologyStorageError } from "../errors.js";
import { Table } from "../model.js";
import { compiledModel, makeStorageModel } from "../ontology/model.js";
import { supportedRevision } from "./components.js";
import { fingerprint, schemaRevision } from "./identity.js";
import { compileUpgradePlan } from "./plan.js";
import type { StorageLayout, StorageModel } from "../ontology/model.js";
import type { ReadTransaction, Transaction } from "../tables.js";
import type { UpgradePlan } from "./plan.js";
import type { ModuleIndex, OntologyIR, ReleaseManifest, OntologyRevision } from "@party-stack/ontology-spec";

export interface ModuleState {
    readonly revision: string;
    readonly definition: string;
    readonly release: string;
    readonly layout: StorageLayout;
    /** Last layout switch that invalidated the physical contents of the old journal. */
    readonly dataGeneration: number;
    /** Only explicit adoption can associate unversioned receipts with a contract. */
    readonly adoptedRevision?: string;
    readonly indexes: readonly ModuleIndex[];
    readonly implementation?: ReleaseManifest["implementation"];
}

export interface RevisionGuard {
    readonly revision: string;
    readonly generation: number;
}

/** Capture once when planning. Reuse this guard on every retry, including after a lost activation reply. */
export const revisionGuard = (state: ModuleState): RevisionGuard => ({
    revision: state.revision,
    generation: state.layout.generation,
});

export interface ModuleRequest {
    readonly namespace: string;
    readonly module: ReleaseManifest;
    /** Adopt just these unversioned layouts, matched by the complete legacy storage signature.
     * Ambiguous matches are rejected. A store with a module always uses its recorded revision. */
    readonly adopt?: readonly string[];
    /** When supplied, require this active revision and generation. null means a new installation. */
    readonly expected?: RevisionGuard | null;
    /** Copy aliased fields to their current spellings, including on a later maintenance release. */
    readonly rewriteRenames?: boolean;
}

export interface Installation {
    readonly plan: UpgradePlan;
    readonly state: ModuleState;
    readonly model: Effect.Success<ReturnType<typeof portableModel>>;
    readonly previous?: ModuleState;
    readonly changed: boolean;
}

export interface Prepared extends Installation {
    readonly source?: Installation["model"];
    readonly stamp?: string;
    readonly retired: readonly string[];
    readonly request: ModuleRequest;
}

export { fingerprint } from "./identity.js";
/** Stable release IDs cover the stored definition, all supported migrations,
 * desired access paths and implementation bindings, independent of physical generation. */
export function moduleIdentity(module: ReleaseManifest) {
    const definition = schemaRevision(module.ontology);
    const release = fingerprint([
        definition,
        module.revision,
        module.implementation,
        module.indexes ?? [],
        module.migrations ?? [],
        ...(module.components ? [{ components: module.components }] : []),
        ...(module.objects ? [{ objects: module.objects }] : []),
        ...(module.version !== undefined || module.imports !== undefined
            ? [module.version, module.imports]
            : []),
    ]);
    return { definition, release };
}
export const catalog = (namespace: string) =>
    Table.make<ModuleState>({ name: JSON.stringify(["ontology", namespace, "modules"]) });
export const pendingUpgrade = (namespace: string) =>
    Table.make<string>({ name: JSON.stringify(["ontology", namespace, "upgrade"]) });
export const lineage = (namespace: string) =>
    Table.make<string>({ name: JSON.stringify(["ontology", namespace, "history"]) });
export const mismatch = (namespace: string, expected: string, actual: string, message: string) =>
    new OntologyStorageError({
        operation: "module",
        reason: new DefinitionMismatch({ namespace, expected, actual, message }),
    });
export const checked = <A>(body: () => A) =>
    Effect.try({
        try: body,
        catch: (cause) =>
            configurationError("module", cause instanceof Error ? cause.message : String(cause)),
    });

const portableModel = Effect.fnUntraced(function* (
    namespace: string,
    ir: OntologyIR,
    layout?: StorageLayout
) {
    const schemas = yield* checked(() =>
        Object.fromEntries(
            Object.entries(compileEffectSchemas(ir).objectSchemas).map(([name, schema]) => [
                name,
                Schema.toEncoded(schema),
            ])
        )
    );
    return yield* makeStorageModel({ namespace, ir, schemas, layout });
});

export const revisionOf = supportedRevision;

/** Only a bijective, same-type field rename can cross this boundary without
 * rewriting the data. Even an explicit, invertible cast might change ordering.
 * Carry physical names through successive releases and fall back to a new
 * layout if a newly introduced field would shadow an older encoding. */
function reuseFields(plan: UpgradePlan, name: string, previous?: StorageLayout["objects"][string]) {
    let fields = new Map(Object.entries(previous?.fields ?? {}));
    for (const step of plan.steps) {
        const update = step.objects.get(name);
        if (!update || update.target.name !== name) return;
        const {
            source,
            target,
            fields: { paths },
        } = update;
        const origins = new Map(source.properties.map((p) => [paths.get(p.name), p]));
        if (
            step.rewrites.includes(name) &&
            (paths.size !== source.properties.length ||
                paths.size !== target.properties.length ||
                target.primaryKey !== source.primaryKey ||
                target.properties.some((p) => {
                    const origin = origins.get(p.name);
                    return !origin || (origin.id ?? origin.name) !== (p.id ?? p.name);
                }))
        )
            return;
        const used = new Set<string>();
        const aliases = new Map<string, string>();
        for (const property of target.properties) {
            const from = origins.get(property.name)?.name;
            const storedAs = from ? (fields.get(from) ?? from) : property.name;
            if (used.has(storedAs)) return;
            used.add(storedAs);
            if (storedAs !== property.name) aliases.set(property.name, storedAs);
        }
        fields = aliases;
    }
    return fields.size ? { fields: Object.fromEntries(fields) } : {};
}

function allocateLayout(
    namespace: string,
    plan: UpgradePlan,
    generation: number,
    rewriteRenames: boolean,
    source?: StorageModel,
    previous?: ModuleState
) {
    const objects = new Map<string, StorageLayout["objects"][string]>();
    const old = source && compiledModel(source);
    const reused = new Map<string, StorageLayout["objects"][string]>();
    const retired: string[] = [];
    if (old)
        for (const [object, store] of old.stores) {
            const fields = reuseFields(plan, object.name, previous?.layout.objects[object.name]);
            if (fields && !(rewriteRenames && fields.fields))
                reused.set(object.name, { table: store.table.name, owner: store.owner, ...fields });
            else retired.push(object.name);
        }
    for (const object of plan.module.ontology.objectTypes) {
        const table = JSON.stringify(["ontology", namespace, "layout", generation, objectTypeId(object)]);
        objects.set(object.name, reused.get(object.name) ?? { table, owner: table });
    }
    return {
        layout: { generation, objects: Object.fromEntries(objects) },
        retired,
    };
}

/** Prepare using one read snapshot. Activation rechecks both stamps under a write fence.
 * A legacy storage stamp never establishes an action contract on its own. */
export const prepareInstallation = Effect.fn("Module.prepare")(function* (
    tx: ReadTransaction,
    request: ModuleRequest
) {
    const { namespace, expected } = request;
    const module = yield* checked(() => immutableDefinition(request.module));
    const previous = yield* tx.get(catalog(namespace), "active");
    const legacyTarget = yield* portableModel(namespace, module.ontology);
    const stamp = (yield* tx.get(compiledModel(legacyTarget).stamp, "definition"))?.signature;
    if (
        expected !== undefined &&
        (expected === null
            ? previous || stamp
            : !previous ||
              expected.generation !== previous.layout.generation ||
              expected.revision !== previous.revision)
    )
        return yield* mismatch(
            namespace,
            expected?.revision ?? "empty",
            previous?.revision ?? "unversioned",
            "The expected module revision or generation changed."
        );
    let from: OntologyRevision = module;
    let source: Installation["model"] | undefined;
    if (previous) {
        const stored = yield* checked(() => revisionOf(module, previous.revision));
        if (
            !stored ||
            (yield* checked(() => fingerprint(ontologyDefinitionSignature(stored.ontology)))) !==
                previous.definition
        )
            return yield* mismatch(
                namespace,
                previous.revision,
                module.revision,
                "Unknown or divergent module history."
            );
        from = stored;
        source = yield* portableModel(namespace, from.ontology, previous.layout);
        if (stamp !== compiledModel(source).signature)
            return yield* mismatch(
                namespace,
                previous.revision,
                "unknown",
                "The installed layout does not match its module."
            );
    } else if (stamp !== undefined) {
        for (const revision of request.adopt ?? []) {
            const candidate = yield* checked(() => revisionOf(module, revision));
            if (!candidate)
                return yield* configurationError("module", `Unknown adoption revision ${revision}.`);
            const model = yield* portableModel(namespace, candidate.ontology);
            if (compiledModel(model).signature !== stamp) continue;
            if (source)
                return yield* configurationError(
                    "module",
                    "Ambiguous legacy layout. Select a single adoption revision."
                );
            from = candidate;
            source = model;
        }
        if (!source)
            return yield* mismatch(
                namespace,
                module.revision,
                "unversioned",
                "Unrecognized legacy storage definition."
            );
    }
    const plan = yield* checked(() => compileUpgradePlan(module, from));
    const { definition, release } = yield* checked(() => moduleIdentity(module));
    if (
        previous?.release === release &&
        source &&
        !(
            request.rewriteRenames &&
            Object.values(previous.layout.objects).some((o) => o.fields && Object.keys(o.fields).length)
        )
    )
        return {
            request,
            source,
            stamp,
            previous,
            plan,
            model: source,
            state: previous,
            retired: [],
            changed: false,
        } satisfies Prepared;
    const generation = (previous?.layout.generation ?? 0) + 1;
    const { layout, retired } = allocateLayout(
        namespace,
        plan,
        generation,
        request.rewriteRenames === true,
        source,
        previous
    );
    const state: ModuleState = {
        revision: module.revision,
        definition,
        release,
        layout,
        // Physical reuse does not make an earlier journal payload compatible.
        dataGeneration:
            retired.length || plan.steps.some((step) => step.rewrites.length)
                ? generation
                : (previous?.dataGeneration ?? 0),
        adoptedRevision: previous ? previous.adoptedRevision : source && from.revision,
        indexes: module.indexes ?? [],
        implementation: module.implementation,
    };
    const model = yield* portableModel(namespace, module.ontology, layout);
    return {
        request,
        source,
        stamp,
        previous,
        plan,
        model,
        state,
        retired,
        changed: true,
    } satisfies Prepared;
});

export const installationOf = ({ plan, state, model, previous, changed }: Prepared): Installation => ({
    plan,
    state,
    model,
    previous,
    changed,
});

export const fence = Effect.fnUntraced(function* (tx: Transaction, prepared: Prepared, operationId?: string) {
    const {
        request: { namespace },
        previous,
        model,
    } = prepared;
    const active = yield* tx.get(catalog(namespace), "active", { forUpdate: true });
    const owner = yield* tx.get(pendingUpgrade(namespace), "active", { forUpdate: true });
    if (owner !== undefined && owner !== operationId)
        return yield* configurationError("module", "Another online upgrade owns this layout.");
    const stored = yield* tx.get(compiledModel(model).stamp, "definition", { forUpdate: true });
    if (
        active?.layout.generation !== previous?.layout.generation ||
        active?.release !== previous?.release ||
        stored?.signature !== prepared.stamp
    )
        return yield* mismatch(
            namespace,
            previous?.revision ?? "empty",
            active?.revision ?? "empty",
            "A competing installation changed the source layout."
        );
});

/** Immutable identities used at both deployment admission and physical installation. */
export function moduleLineage(module: ReleaseManifest): ReadonlyMap<string, string> {
    const entries = new Map<string, string>();
    for (const [slot, component] of Object.entries(module.components ?? {})) {
        const lineage = moduleLineage({
            ...component,
            revision: component.revision ?? schemaRevision(component.ontology),
        });
        for (const [key, digest] of lineage) entries.set(JSON.stringify([slot, key]), digest);
    }
    const edges = module.migrations ?? [];
    for (const [index, edge] of edges.entries()) {
        const next = edges[index + 1]?.from ?? module;
        entries.set(
            `revision:${edge.from.revision}`,
            fingerprint(ontologyDefinitionSignature(edge.from.ontology))
        );
        entries.set(
            `transition:${edge.id}`,
            fingerprint([edge, next.revision, ontologyDefinitionSignature(next.ontology)])
        );
    }
    const implementation = module.implementation;
    if (implementation) entries.set(`implementation:${implementation.id}`, fingerprint(implementation));
    entries.set(`revision:${module.revision}`, schemaRevision(module.ontology));
    return entries;
}

export const reserveHistory = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    checkOnly = false
) {
    const {
        request: { namespace },
        plan,
    } = prepared;
    const history = lineage(namespace);
    const entries = moduleLineage(plan.module);
    for (const [key, value] of entries) {
        const existing = yield* tx.get(history, key, { forUpdate: true });
        if (existing && existing !== value)
            return yield* configurationError("module", `${key} is immutable.`);
        if (!existing && !checkOnly) yield* tx.put(history, key, value);
    }
});
