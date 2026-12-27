import {
    makeOntologyBackend,
    queryHandler,
    supportsActionRetry,
    watchObjects,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { objectDocument, planQueryWatch, queryObjectTypes } from "@party-stack/ontology-backend/query";
import { Effect, Stream } from "effect";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { failure, identity } from "./deployments.js";
import type { BoundOntology, FollowReference, AdapterRequest } from "./binding.js";
import type { OntologyIR, OntologyReference, QueryDocument } from "@party-stack/ontology-spec";
import type { CompositionPlan } from "@party-stack/ontology-storage/module";

interface Source {
    readonly view: BoundOntology;
    readonly follow: FollowReference;
}

const unavailable = () => failure("NotFound", "Resource not found.");

/** Full document planning stays in the common executor. Only leaf reads,
 * change notifications and individual operations need routing. */
export function composeBackend(
    request: AdapterRequest,
    plan: CompositionPlan,
    inputs: ReadonlyMap<string, Source>
) {
    const ir = request.ontology;
    const lookup = (map: Readonly<Record<string, string>>, name: string) =>
        Object.hasOwn(map, name) ? map[name] : undefined;
    const object = (type: string) => {
        const slot = lookup(plan.objects, type);
        return slot === undefined ? undefined : inputs.get(slot);
    };
    const files = (source?: OntologyReference["source"]) => source && object(source.objectType)?.view.backend;
    const backends = Array.from(inputs.values(), (s) => s.view.backend);
    const portable = makeOntologyBackend({
        ir,
        name: "composition",
        sourceId: identity([
            request.partition.namespace,
            request.principal,
            [...inputs.keys()].sort().map((slot) => {
                const { view } = inputs.get(slot)!;
                return [slot, view.backend.sourceId, view.context];
            }),
        ]),
        context: request.context,
        networks: [...new Set(backends.flatMap((b) => b.networks ?? ["internet"]))],
        scan: (selection, _columns, budget) => {
            const type = selection.from.source.objectType;
            const part = object(type);
            return (
                part?.view.backend.query(selection, { readLimits: budget?.limits }) ??
                Effect.fail(unavailable())
            );
        },
        watch: watchObjects((subset) => {
            const part = object(subset.from.source.objectType);
            const watcher = part && planQueryWatch(part.view.ir, objectDocument(subset), part.view.backend);
            // A composed projection owns no cross-source cursor. A change is
            // a reason to reread, not a delta to apply to another authority.
            return watcher && Effect.map(watcher, Stream.as(undefined));
        }),
        refresh: (subset) => {
            const part = object(subset.from.source.objectType);
            return part?.view.backend.refresh?.(subset);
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
        attachments: backends.some((b) => b.attachments)
            ? {
                  read: (value, options) =>
                      files(value.source)?.attachments?.read(value, options) ?? Effect.fail(unavailable()),
                  metadata: (value, options) =>
                      files(value.source)?.attachments?.metadata(value, options) ??
                      Effect.fail(unavailable()),
              }
            : undefined,
        encrypted: backends.some((b) => b.encrypted)
            ? {
                  decrypt: (value) =>
                      files(value.source)?.encrypted?.decrypt(value) ?? Effect.fail(unavailable()),
              }
            : undefined,
    });
    // Route an independent projection only when one binding owns its entire
    // dependency set. Always call the child's *authorized* query. Siblings,
    // correlated reads and lookups still share the normal residual planner.
    function destination(fragment: QueryDocument) {
        const types = queryObjectTypes(ir, fragment);
        if (!types?.length || ir.context) return;
        const part = object(types[0]!);
        if (!part || part.view.ir.context || !types.every((type) => object(type) === part)) return;
        const run = part.view.backend.query;
        return run.canPushDown?.(fragment) ? run : undefined;
    }
    const backend: OntologyBackendService = {
        ...portable,
        query: queryHandler(
            (document, settings) => (destination(document) ?? portable.query)(document, settings),
            (subset, settings) => portable.query(subset, settings),
            (fragment) => !!destination(fragment)
        ),
    };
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
    const egress: BoundOntology["egress"] = Array.from(inputs.values()).some((s) => s.view.egress)
        ? {
              open: (ref) =>
                  (ref.source && object(ref.source.objectType)?.view.egress?.open(ref)) ??
                  Effect.fail(unavailable()),
          }
        : undefined;
    return { backend, follow, visible, egress };
}
