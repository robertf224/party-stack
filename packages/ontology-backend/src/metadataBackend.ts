import { cloneDefinition, defineModule, o, withDefinitionIds } from "@party-stack/ontology-spec";
import metaOntology from "@party-stack/ontology-spec/meta";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { installModuleIn, readModuleState, moduleIdentity } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Stream } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { makeOntologyBackend, queryHandler } from "./query.js";
import { compileObjectSubset } from "./subset.js";
import type { OntologyBackendService, SubsetWatchEvent, ActionReceipt } from "./index.js";
import type { OntologyIR, OntologyModule } from "@party-stack/ontology-spec";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { TablesService } from "@party-stack/ontology-storage/tables";
export interface MetadataBackendOptions {
    /** Emits when the definition this backend describes has been replaced. Watches report it as
     * a reset, so a replica of the metadata reloads it. */
    readonly replaced?: Stream.Stream<unknown, BackendError>;
}
/** Serve a definition as meta ontology rows. */
export function makeMetadataBackend(
    ir: OntologyIR,
    options: MetadataBackendOptions = {}
): OntologyBackendService {
    return metadataRows(ir, options);
}

function metadataRows(
    ir: OntologyIR,
    options: MetadataBackendOptions,
    module?: {
        readonly meta: OntologyIR;
        readonly active: { revision: string; generation: number };
    }
): OntologyBackendService {
    const schema = module?.meta ?? metaOntology;
    // Meta rows always carry ids; a definition without them is given its defaults.
    ir = withDefinitionIds(cloneDefinition(ir));

    return makeOntologyBackend({
        ir: schema,
        name: "local-metadata",
        sourceId: "local-metadata",
        supportsIdempotency: false,
        scan: (request) =>
            Effect.flatMap(compileObjectSubset(schema, request), (subset) =>
                Effect.suspend(() => {
                    const rows: Record<string, readonly object[]> = {
                        Ontology: [
                            {
                                id: "ontology",
                                displayName: ir.displayName,
                                description: ir.description,
                                context: ir.context,
                                policy: ir.policy,
                            },
                        ],
                        ObjectType: ir.objectTypes,
                        ValueType: ir.types,
                        LinkType: ir.linkTypes,
                        ActionType: ir.actionTypes,
                        Function: ir.functions,
                        Module: module ? [{ id: "active", ...module.active }] : [],
                    };
                    const type = schema.objectTypes.find((type) => type.name === subset.objectType);
                    if (!type)
                        return Effect.fail(
                            new BackendError({
                                operation: "loadSubset",
                                kind: "InvalidRequest",
                                message: "Unknown metadata object type.",
                                retryable: false,
                            })
                        );
                    return Effect.succeed({
                        rows: evaluateQuery(
                            rows[subset.objectType]!.map((row) => ({
                                key: (row as Record<string, unknown>)[type.primaryKey] as string,
                                value: row as Record<string, unknown>,
                            })),
                            subset.query ?? {}
                        ),
                        complete: true,
                    });
                })
            ),
        ...(options.replaced && {
            watch: () => Effect.succeed(Stream.map(options.replaced!, (): SubsetWatchEvent => "reset")),
        }),
        applyAction: () =>
            Effect.fail(
                new BackendError({
                    operation: "applyAction",
                    kind: "NotImplemented",
                    message: "Metadata is read-only.",
                    retryable: false,
                })
            ),
        executeFunction: () =>
            Effect.fail(
                new BackendError({
                    operation: "executeFunction",
                    kind: "NotImplemented",
                    message: "Local metadata has no functions.",
                    retryable: false,
                })
            ),
    });
}

const text = (name: string) => ({ name, displayName: name, type: o.string({}) });
const number = (name: string) => ({ name, displayName: name, type: o.integer({}) });
const version = [text("revision"), number("generation")];
/** Administrative metadata is an opt-in capability. Ordinary metadata stays read-only. */
export const moduleMetadataOntology: OntologyIR = {
    ...metaOntology,
    objectTypes: [
        ...metaOntology.objectTypes,
        {
            name: "Module",
            displayName: "Module",
            pluralDisplayName: "Modules",
            primaryKey: "id",
            properties: [text("id"), ...version],
        },
    ],
    actionTypes: [
        {
            name: "patchOntology",
            displayName: "Activate a staged ontology revision",
            parameters: [text("expectedRevision"), number("expectedGeneration"), text("revision")],
            logic: [],
            returnType: o.struct({ fields: version }),
        },
    ],
};

const patchSchema = Schema.Struct({
    expectedRevision: Schema.NonEmptyString,
    expectedGeneration: Schema.Int,
    revision: Schema.NonEmptyString,
});
type Patch = typeof patchSchema.Type;
export interface ModuleMetadataOptions {
    readonly namespace: string;
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    /** Immutable releases registered by this deployment. No caller-supplied code, expressions or locators. */
    readonly releases: readonly OntologyModule[];
    /** Authenticate every read, patch and retry. Return the principal's stable receipt partition. */
    readonly authorize: (
        request: { readonly kind: "read" } | { readonly kind: "patch"; readonly patch: Patch }
    ) => Effect.Effect<string, BackendError>;
}
const patchError = (kind: BackendError["kind"], message: string) =>
    new BackendError({
        kind,
        message,
        operation: "patchOntology",
        retryable: false,
    });
const patchBoundary = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(Effect.mapError((cause) => classifyBackendFailure("patchOntology", cause)));
export function makeModuleMetadataBackend(options: ModuleMetadataOptions): OntologyBackendService {
    const { tables, namespace, blobs, authorize } = options;
    const releases = new Map<
        string,
        { module: OntologyModule; release: string; metadata: Map<number, OntologyBackendService> }
    >();
    for (const staged of options.releases) {
        const module = defineModule(staged);
        if (!module.revision || releases.has(module.revision))
            throw new TypeError("Staged revisions must be nonempty and unique.");
        releases.set(module.revision, {
            module,
            release: moduleIdentity(module).release,
            metadata: new Map(),
        });
    }
    const receipts = Table.make<{ fingerprint: string; result: { revision: string; generation: number } }>({
        name: JSON.stringify(["ontology", namespace, "patches"]),
    });
    const principal = (request: Parameters<typeof authorize>[0]) =>
        Effect.flatMap(authorize(request), (scope) =>
            scope
                ? Effect.succeed(scope)
                : Effect.fail(patchError("Forbidden", "An authorized scope is required."))
        );
    const read = Effect.gen(function* () {
        yield* principal({ kind: "read" });
        const state = yield* patchBoundary(readModuleState(tables, namespace));
        const entry = state && releases.get(state.revision);
        if (!state || !entry || entry.release !== state.release)
            return yield* patchError(
                "SchemaMismatch",
                "The active release is unavailable in this deployment."
            );
        const generation = state.layout.generation;
        let backend = entry.metadata.get(generation);
        if (!backend) {
            backend = metadataRows(
                entry.module.ontology,
                {},
                { meta: moduleMetadataOntology, active: { revision: state.revision, generation } }
            );
            entry.metadata.clear();
            entry.metadata.set(generation, backend);
        }
        return { backend, generation };
    });
    return {
        name: "module-metadata",
        sourceId: JSON.stringify(["module-metadata", namespace]),
        supportsIdempotency: true,
        networks: [],
        query: queryHandler(
            (document, settings) => Effect.flatMap(read, (r) => r.backend.query(document, settings)),
            (selection, settings) => Effect.flatMap(read, (r) => r.backend.query(selection, settings))
        ),
        check: () => ({ intervalMs: 1000, version: Effect.map(read, (r) => String(r.generation)) }),
        applyAction: Effect.fn("Module.patchOntology")(function* (request) {
            if (request.name !== "patchOntology" || !request.id || request.attachmentUploads?.length)
                return yield* patchError(
                    "InvalidRequest",
                    "A patch requires a stable invocation ID and no attachments."
                );
            const patch = yield* Schema.decodeUnknownEffect(patchSchema)(request.parameters, {
                onExcessProperty: "error",
            }).pipe(Effect.mapError(() => patchError("InvalidRequest", "Invalid patch request.")));
            const scope = yield* principal({ kind: "patch", patch });
            const key = JSON.stringify([scope, request.id]);
            const target = releases.get(patch.revision);
            if (!target) return yield* patchError("NotFound", "Unknown staged revision.");
            const fingerprint = JSON.stringify([
                patch.expectedRevision,
                patch.expectedGeneration,
                target.release,
            ]);
            const receipt = (result: { revision: string; generation: number }): ActionReceipt => ({
                operationId: request.id,
                outcome: "committed",
                result,
            });
            return yield* patchBoundary(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const previous = yield* tx.get(receipts, key, { forUpdate: true });
                        if (previous) {
                            if (previous.fingerprint !== fingerprint)
                                return yield* patchError(
                                    "Conflict",
                                    "This operation ID identifies another patch."
                                );
                            return receipt(previous.result);
                        }
                        const active = yield* readModuleState(tables, namespace);
                        if (
                            !active ||
                            active.revision !== patch.expectedRevision ||
                            active.layout.generation !== patch.expectedGeneration
                        )
                            return yield* patchError(
                                "Conflict",
                                "The active revision changed. Reload before patching."
                            );
                        if (active.release !== releases.get(active.revision)?.release)
                            return yield* patchError("SchemaMismatch", "Unknown active implementation.");
                        if (target.module.implementation?.id !== active.implementation?.id)
                            return yield* patchError(
                                "InvalidRequest",
                                "Implementation changes require deployment."
                            );
                        const installation = yield* installModuleIn(tx, {
                            namespace,
                            blobs,
                            module: target.module,
                            expected: {
                                revision: patch.expectedRevision,
                                generation: patch.expectedGeneration,
                            },
                        });
                        const result = {
                            revision: installation.state.revision,
                            generation: installation.state.layout.generation,
                        };
                        yield* tx.put(receipts, key, { fingerprint, result });
                        return receipt(result);
                    })
                )
            );
        }),
        executeFunction: () => Effect.fail(patchError("NotImplemented", "Module metadata has no functions.")),
    };
}
