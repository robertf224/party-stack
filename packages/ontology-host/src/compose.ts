import {
    makeOntologyBackend,
    supportsActionRetry,
    watchObjects,
    type OntologyBackendService,
    type BackendError,
} from "@party-stack/ontology-backend";
import { objectDocument, planQueryWatch } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect, Stream } from "effect";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { failure, identity } from "./deployments.js";
import type { BoundOntology, FollowReference, ProviderRequest } from "./binding.js";
import type { OntologyIR, OntologyReference, ObjectTypeDef } from "@party-stack/ontology-spec";
import type { CompositionPlan } from "@party-stack/ontology-storage/module";

/** A capability for one readable object. The merged view receives no operation
 * for writing to the parent or choosing a different key. */
export interface ParentObject {
    readonly source: NonNullable<OntologyReference["source"]>;
    readonly read: Effect.Effect<Record<string, unknown>, BackendError>;
    readonly type: ObjectTypeDef;
    readonly watch: () => ReturnType<NonNullable<OntologyBackendService["watch"]>>;
    readonly refresh: () => ReturnType<NonNullable<OntologyBackendService["refresh"]>>;
    readonly handles: Pick<OntologyBackendService, "attachments" | "encrypted">;
}

interface Source {
    readonly view: BoundOntology;
    readonly follow: FollowReference;
}

const unavailable = () => failure("NotFound", "Resource not found.");

/** Full document planning stays in the common executor. Only leaf reads,
 * change notifications and individual operations need routing. */
export function composeBackend(
    request: ProviderRequest,
    plan: CompositionPlan,
    inputs: ReadonlyMap<string, Source>,
    parent: ParentObject | undefined
) {
    const ir = request.ontology;
    const lookup = (map: Readonly<Record<string, string | null>>, name: string) =>
        Object.hasOwn(map, name) ? map[name] : undefined;
    const object = (type: string) => {
        const slot = lookup(plan.objects, type);
        return slot === null ? null : slot === undefined ? undefined : inputs.get(slot);
    };
    // The outer projection verifies membership in the visible property first.
    // Never resolve a handle against a different document in the parent.
    const files = (source?: Pick<ParentObject["source"], "objectType" | "primaryKey">) => {
        if (!source) return;
        const part = object(source.objectType);
        return part === null && parent && source.primaryKey === parent.source.primaryKey
            ? parent.handles
            : part?.view.backend;
    };
    const backends = Array.from(inputs.values(), (s) => s.view.backend);
    const handles = parent ? [...backends, parent.handles] : backends;
    const backend = makeOntologyBackend({
        ir,
        name: "composition",
        // An explicit projection of the containing object changes the visible
        // data. The durable stores still use the instance's stable namespace.
        sourceId: identity([
            request.partition.namespace,
            request.principal,
            [...inputs.keys()].sort().map((slot) => {
                const { view } = inputs.get(slot)!;
                return [slot, view.backend.sourceId, view.context];
            }),
            parent && [parent.source.objectType, parent.source.primaryKey],
        ]),
        context: request.context,
        networks: [...new Set(backends.flatMap((b) => b.networks ?? ["internet"]))],
        scan: (selection, _columns, budget) => {
            const type = selection.from.source.objectType;
            const part = object(type);
            if (part) return part.view.backend.query(selection, { readLimits: budget?.limits });
            if (part !== null || !parent || type !== parent.source.objectType)
                return Effect.fail(unavailable());
            const fields = ir.objectTypes.find((t) => t.name === type)!.properties;
            return Effect.gen(function* () {
                const { query } = yield* compileObjectSubset(ir, selection, request.context);
                const row = yield* parent.read;
                const value = Object.fromEntries(
                    fields.filter((p) => Object.hasOwn(row, p.name)).map((p) => [p.name, row[p.name]])
                );
                return {
                    rows: evaluateQuery([{ key: parent.source.primaryKey, value }], query ?? {}),
                    complete: true,
                };
            });
        },
        watch: watchObjects((subset) => {
            const part = object(subset.from.source.objectType);
            const watcher =
                part === null
                    ? parent?.watch()
                    : part && planQueryWatch(part.view.ir, objectDocument(subset), part.view.backend);
            // A composed projection owns no cross-source cursor. A change is
            // a reason to reread, not a delta to apply to another authority.
            return watcher && Effect.map(watcher, Stream.as(undefined));
        }),
        refresh: (subset) => {
            const part = object(subset.from.source.objectType);
            return part === null ? parent?.refresh() : part?.view.backend.refresh?.(subset);
        },
        action: (name) => {
            const slot = lookup(plan.actions, name);
            const source = slot && inputs.get(slot)?.view.backend;
            if (!source) return;
            const advertised = source.actionCapabilities?.find((c) => c.name === name);
            return {
                supportsIdempotency: supportsActionRetry(source, name),
                apply: (invocation) => source.applyAction({ ...invocation, name }),
                validate:
                    source.validateAction && advertised?.validate !== false
                        ? (params, options) => source.validateAction!(name, params, options)
                        : undefined,
                resolveParameters:
                    source.resolveActionParameters && advertised?.resolveParameters !== false
                        ? (params) => source.resolveActionParameters!(name, params)
                        : undefined,
            };
        },
        executeFunction: (name, params, uploads) => {
            const slot = lookup(plan.functions, name);
            const source = slot && inputs.get(slot)?.view.backend;
            return source ? source.executeFunction(name, params, uploads) : Effect.fail(unavailable());
        },
        attachments: handles.some((b) => b.attachments)
            ? {
                  read: (value, options) =>
                      files(value.source)?.attachments?.read(value, options) ?? Effect.fail(unavailable()),
                  metadata: (value, options) =>
                      files(value.source)?.attachments?.metadata(value, options) ??
                      Effect.fail(unavailable()),
              }
            : undefined,
        encrypted: handles.some((b) => b.encrypted)
            ? {
                  decrypt: (value) =>
                      files(value.source)?.encrypted?.decrypt(value) ?? Effect.fail(unavailable()),
              }
            : undefined,
    });
    const follow: FollowReference = (ref, grant) =>
        ref.source
            ? (object(ref.source.objectType)?.follow(ref, grant) ?? Effect.fail(unavailable()))
            : Effect.fail(unavailable());
    // The release describes the largest possible contract. Specialize it
    // for this principal before granting that contract a second time.
    function visible(surface: OntologyIR) {
        const views = [...inputs.values()].map(({ view }) => view.ir);
        const types = new Map(
            views.flatMap((ir) => ir.objectTypes.map((type) => [type.name, type.properties] as const))
        );
        if (parent) types.set(parent.type.name, parent.type.properties);
        const properties = surface.objectTypes.map((t) => {
            const names = new Set(types.get(t.name)?.map((p) => p.name));
            return [t.name, t.properties.filter((p) => names.has(p.name)).map((p) => p.name)] as const;
        });
        const projected = projectOntologyDefinition({
            ir: surface,
            allowedObjectTypeProperties: Object.fromEntries(properties),
            filterSchemaByAuthorization: true,
            visibleActionTypes: views.flatMap((ir) => ir.actionTypes.map((a) => a.name)),
            visibleFunctions: views.flatMap((ir) => ir.functions.map((f) => f.name)),
        });
        // A field granted conditionally can be missing from individual rows.
        for (const type of projected.objectTypes) {
            const optional = new Set(
                types
                    .get(type.name)
                    ?.filter((p) => p.type.kind === "optional")
                    .map((p) => p.name)
            );
            type.properties = type.properties.map((p) =>
                optional.has(p.name) && p.type.kind !== "optional"
                    ? { ...p, type: { kind: "optional", value: { type: p.type } } }
                    : p
            );
        }
        return projected;
    }
    return { backend, follow, visible };
}
