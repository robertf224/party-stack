import {
    objectExecutor,
    readObjects,
    makeOntologyBackend,
    objectRead,
    supportsActionRetry,
    watchObjects,
} from "@party-stack/ontology-backend";
import {
    objectDocument,
    planQueryWatch,
    queryObjectTypes,
    mergeWrites,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { resolveQuerySources, type ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import { localName } from "@party-stack/ontology-spec/utils";
import { Effect, Stream } from "effect";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { failure, identity } from "./deployments.js";
import type { BoundOntology, FollowReference, InstanceRequest } from "./binding.js";
import type { ObserveInputs } from "@party-stack/ontology-backend/owned";
import type { OntologyIR, OntologyReference, QueryDocument } from "@party-stack/ontology-spec";
import type { CompositionPlan } from "@party-stack/ontology-storage/module";

interface Source {
    readonly observe?: ObserveInputs;
    readonly view: Pick<BoundOntology, "ir" | "backend" | "context" | "egress">;
    readonly follow?: FollowReference;
}

const unavailable = () => failure("NotFound", "Resource not found.");

/** Full document planning stays in the common executor. Only leaf reads,
 * change notifications and individual operations need routing. */
export function composeBackend(
    request: Pick<InstanceRequest, "ontology" | "principal" | "context"> & {
        readonly partition: Pick<InstanceRequest["partition"], "namespace">;
    },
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
    const original = (name: string) => localName(plan.originals.objects, name);
    const mapSource = <S extends { objectType: string }>(source: S) => {
        const objectType = original(source.objectType);
        return objectType === source.objectType ? source : { ...source, objectType };
    };
    const leaf = (subset: ObjectSubset) => {
        const source = mapSource(subset.from.source);
        return source === subset.from.source ? subset : { ...subset, from: { ...subset.from, source } };
    };
    const files = (source?: OntologyReference["source"]) => source && object(source.objectType)?.view.backend;
    const backends = Array.from(inputs.values(), (s) => s.view.backend);
    // Only an independent fragment entirely owned by one child can move.
    // A cross-source join needs the composition's scope and residual reader.
    function owner(fragment: QueryDocument) {
        if (ir.context || ir.user) return;
        const types = queryObjectTypes(ir, fragment);
        if (!types?.length) return;
        const part = object(types[0]!);
        if (
            !part ||
            part.view.ir.context ||
            part.view.ir.user ||
            !types.every((type) => object(type) === part)
        )
            return;
        const renamed = types.some((type) => type !== original(type));
        if (renamed && fragment.inputs?.length) return;
        const document = renamed
            ? resolveQuerySources(ir, fragment, undefined, {
                  target: part.view.ir,
                  source: mapSource,
                  path: (_, path) => [...path],
              })
            : fragment;
        return { backend: part.view.backend, document };
    }
    const backend = makeOntologyBackend({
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
        supports: (fragment) => {
            const scan = objectRead(fragment);
            const child = scan ? undefined : owner(fragment);
            // Scans call the child's planned reader, so even a child which
            // needs residual evaluation can answer our leaf exactly.
            return {
                execute: scan
                    ? "exact"
                    : (child?.backend.supports?.(child.document).execute ?? "unsupported"),
                watch: scan ? "exact" : "unsupported",
            };
        },
        execute: (fragment, settings) => {
            if (settings.coverage)
                return objectExecutor((selection, _columns, budget) => {
                    const type = selection.from.source.objectType;
                    const part = object(type);
                    return (
                        (part &&
                            readObjects(part.view.backend, leaf(selection), {
                                readLimits: budget?.limits,
                            })) ??
                        Effect.fail(unavailable())
                    );
                })(fragment, settings);
            const child = owner(fragment);
            if (
                !child ||
                (objectRead(fragment) && child.backend.supports?.(child.document).execute !== "exact")
            )
                return;
            return child.backend.execute(child.document, settings);
        },
        networks: [...new Set(backends.flatMap((b) => b.networks ?? ["internet"]))],

        watch: watchObjects((subset) => {
            const part = object(subset.from.source.objectType);
            const watcher =
                part && planQueryWatch(part.view.ir, objectDocument(leaf(subset)), part.view.backend);
            // A composed projection owns no cross-source cursor. A change is
            // a reason to reread, not a delta to apply to another authority.
            return watcher && Effect.map(watcher, Stream.as(undefined));
        }),
        refresh: (subset) => {
            const part = object(subset.from.source.objectType);
            return part?.view.backend.refresh?.(leaf(subset));
        },
        action: (local) => {
            const slot = lookup(plan.actions, local);
            const name = localName(plan.originals.actions, local);
            const source = slot && inputs.get(slot)?.view.backend;
            if (!source || !slot) return;
            const names = Object.hasOwn(plan.aliases, slot) ? plan.aliases[slot]?.objectTypes : undefined;
            const advertised = source.actionCapabilities?.find((c) => c.name === name);
            return {
                supportsIdempotency: supportsActionRetry(source, name),
                apply: (invocation) =>
                    source.applyAction({ ...invocation, name }).pipe(
                        Effect.map((receipt) =>
                            !receipt.affected
                                ? receipt
                                : {
                                      ...receipt,
                                      affected: receipt.affected.flatMap((target) => {
                                          const objectType = localName(names, target.objectType);
                                          return lookup(plan.objects, objectType) === slot
                                              ? [{ ...target, objectType }]
                                              : [];
                                      }),
                                  }
                        )
                    ),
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
            return source
                ? source.executeFunction(localName(plan.originals.functions, name), params, uploads)
                : Effect.fail(unavailable());
        },
        streamFunction: (name, params) => {
            const slot = lookup(plan.functions, name);
            const source = slot && inputs.get(slot)?.view.backend;
            return source && source.streamFunction
                ? source.streamFunction(localName(plan.originals.functions, name), params)
                : Stream.fail(unavailable());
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
                  ...(backends.some((b) => b.encrypted?.encrypt) && {
                      encrypt: (request: import("@party-stack/ontology-backend").EncryptRequest) => {
                          const slot = lookup(plan.actions, request.actionType);
                          const source = slot ? inputs.get(slot)?.view.backend : undefined;
                          return (
                              source?.encrypted?.encrypt?.({
                                  ...request,
                                  actionType: localName(plan.originals.actions, request.actionType),
                              }) ?? Effect.fail(unavailable())
                          );
                      },
                  }),
                  decrypt: (value) =>
                      files(value.source)?.encrypted?.decrypt(value) ?? Effect.fail(unavailable()),
              }
            : undefined,
    });
    const follow: FollowReference = (ref, grant) =>
        ref.source
            ? (object(ref.source.objectType)?.follow?.(ref, grant) ?? Effect.fail(unavailable()))
            : Effect.fail(unavailable());
    // The release describes the largest possible contract. Specialize it
    // for this principal before granting that contract a second time.
    function visible(surface: OntologyIR) {
        // Resolve the owning slot before looking up the original name.
        // A namesake on another input cannot grant properties or actions.
        const types = new Map<string, OntologyIR["objectTypes"][number]["properties"]>();
        const actions: string[] = [],
            functions: string[] = [];
        for (const [slot, { view }] of inputs) {
            const names = Object.hasOwn(plan.aliases, slot) ? plan.aliases[slot] : undefined;
            for (const type of view.ir.objectTypes) {
                const local = localName(names?.objectTypes, type.name);
                if (lookup(plan.objects, local) === slot) types.set(local, type.properties);
            }
            for (const action of view.ir.actionTypes) {
                const local = localName(names?.actionTypes, action.name);
                if (lookup(plan.actions, local) === slot) actions.push(local);
            }
            for (const fn of view.ir.functions) {
                const local = localName(names?.functions, fn.name);
                if (lookup(plan.functions, local) === slot) functions.push(local);
            }
        }
        const properties = surface.objectTypes.map((t) => {
            const names = new Set(types.get(t.name)?.map((p) => p.name));
            return [t.name, t.properties.filter((p) => names.has(p.name)).map((p) => p.name)] as const;
        });
        const projected = projectOntologyDefinition({
            ir: surface,
            allowedObjectTypeProperties: Object.fromEntries(properties),
            filterSchemaByAuthorization: true,
            visibleActionTypes: actions,
            visibleFunctions: functions,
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
    // Group dependencies by binding before subscribing. One commit from one
    // child produces one input batch, even when several aliases are touched.
    // Only the private host link carries these hints. All data reads still
    // cross the child projection and the outer authorization layer.
    const observe: ObserveInputs = (document) => {
        const types = queryObjectTypes(ir, document);
        if (!types?.length) return;
        const bindings = new Map<Source, Map<string, string[]>>();
        for (const alias of types) {
            const source = object(alias);
            if (!source?.observe) return;
            const fields = bindings.get(source) ?? new Map<string, string[]>();
            const name = original(alias);
            fields.set(name, [...(fields.get(name) ?? []), alias]);
            bindings.set(source, fields);
        }
        const plans: { acquire: NonNullable<ReturnType<ObserveInputs>>; names: Map<string, string[]> }[] = [];
        for (const [binding, names] of bindings) {
            const acquire = binding.observe!(
                objectDocument([...names.keys()].map((name) => objectSubset(name)))
            );
            if (!acquire) return;
            plans.push({ acquire, names });
        }
        return (wake) =>
            Effect.map(
                Effect.forEach(plans, ({ acquire, names }) =>
                    Effect.map(acquire(wake), (take) => ({ take, names }))
                ),
                (sources) => () => {
                    const inputs = sources.map(({ take, names }) => ({ read: take(), names }));
                    return Effect.gen(function* () {
                        let all: QueryWrites | null = [];
                        for (const { read, names } of inputs) {
                            const writes = yield* read;
                            if (!writes) return null;
                            all =
                                mergeWrites(
                                    all,
                                    writes.flatMap(({ objectType, key }) =>
                                        (names.get(objectType) ?? []).map((alias) => ({
                                            objectType: alias,
                                            key,
                                        }))
                                    )
                                ) ?? null;
                            if (!all) return null;
                        }
                        return all;
                    });
                }
            );
    };
    return { backend, follow, visible, egress, observe };
}
