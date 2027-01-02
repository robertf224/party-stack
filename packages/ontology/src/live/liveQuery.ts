import { classifyBackendFailure } from "@party-stack/ontology-backend";
import {
    QueryDemandObserver,
    queryMaterializer,
    type LiveQueryBatch,
    type ReplicaService,
} from "@party-stack/ontology-replica";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Fiber, Stream } from "effect";
import { fragmentPlan } from "./fragments.js";
import { bindQuerySources } from "./querySources.js";
import type {
    OntologyReplica,
    LiveQuery,
    LiveQueryListener,
    LiveQueryPlan,
    LiveQuerySnapshot,
    LiveQueryOptions,
} from "./OntologyReplica.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";
import type { Context, Scope } from "effect";

const identity = Table.make({ name: "live-query" });
const loading = { status: "loading" } as const;

/** Active calls in this view share a producer even when the builder or
 * inputs are constructed inline. Never cache an idle handle or share across
 * owners. A raw document, a named record and a single typed query can have
 * identical wire representations and different return values. */
export function makeLiveQuery(
    acquire: Effect.Effect<
        Pick<ReplicaService, "liveQuery">,
        import("@party-stack/ontology-backend").BackendError
    >,
    view: Scope.Scope,
    context: Context.Context<never>,
    ir: () => OntologyIR,
    diagnostics?: WeakMap<object, LiveQueryPlan>
): OntologyReplica["liveQuery"] {
    const active = new Map<string, LiveQuery<unknown>>();
    const create = function <Result>(
        query: QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
        settings: LiveQueryOptions & { fragments?: readonly string[] } = {}
    ): LiveQuery<Result> {
        const { fragments, ...rest } = settings;
        const { options, definitions, key: sourceKey } = bindQuerySources(rest);
        const typed = isTypedQuery(query)
            ? compileQuery(query, { ir: ir(), sources: definitions })
            : undefined;
        const document = typed?.document ?? (query as QueryDocument);
        const unwrap = typed?.unwrap ?? ((result: unknown) => result);
        const open = (
            doc: QueryDocument,
            single: boolean,
            select: (result: Record<string, unknown>) => unknown,
            fields?: readonly string[]
        ): LiveQuery<unknown> => {
            const key = identity.encode([
                single ? "single" : typed ? "record" : "document",
                doc,
                {
                    inputs: options.inputs,
                    sources: sourceKey,
                    readFrom: options.readFrom,
                    waitFor: options.waitFor,
                    checkpoint: options.checkpoint ?? false,
                    fragments: fields,
                },
            ]);
            const held = active.get(key);
            if (held) return held;
            const plan = fields?.length
                ? fragmentPlan(
                      ir(),
                      doc,
                      fields,
                      select,
                      (branch, extract) => open(branch, true, extract),
                      definitions
                  )
                : undefined;
            return makeQueryHandle(
                view,
                context,
                () => Stream.unwrap(Effect.map(acquire, (replica) => replica.liveQuery(doc, options))),
                plan?.unwrap ?? select,
                { key, active, diagnostics, document: doc, single, fragments: plan }
            );
        };
        return open(document, typed?.single === true, unwrap, fragments) as LiveQuery<Result>;
    };
    return create as OntologyReplica["liveQuery"];
}

/** A scoped projection over a batch stream. Keep private sources, such as the
 * owner's pending requests, outside the public system query namespace. */
export function makeQueryHandle<Result>(
    view: Scope.Scope,
    context: Context.Context<never>,
    changes: () => Stream.Stream<LiveQueryBatch, import("@party-stack/ontology-backend").BackendError>,
    unwrap: (result: Record<string, unknown>) => Result,
    group?: {
        readonly diagnostics?: WeakMap<object, LiveQueryPlan>;
        readonly fragments?: ReturnType<typeof fragmentPlan>;
        readonly single: boolean;
        readonly document: QueryDocument;
        readonly key: string;
        readonly active: Map<string, LiveQuery<unknown>>;
    }
): LiveQuery<Result> {
    const lookup = () => group?.active.get(group.key) as LiveQuery<Result> | undefined;
    const existing = lookup();
    if (existing) return existing;
    let snapshot: LiveQuerySnapshot<Result> = loading;
    const listeners = new Set<() => void>();
    let running: Fiber.Fiber<void> | undefined;
    const start = () => {
        const scans = new Set<CompiledSubset>();
        const plan = group?.diagnostics && {
            document: group.document,
            single: group.single,
            get demands() {
                return [...scans];
            },
        };
        const observe = (scan: CompiledSubset) => {
            scans.add(scan);
            return () => {
                scans.delete(scan);
            };
        };
        const publish = (next: LiveQuerySnapshot<Result>) => {
            if (running !== fiber || view.state._tag === "Closed") return;
            snapshot = next;
            if (plan) group?.diagnostics?.set(next, plan);
            for (const listener of [...listeners]) if (listeners.has(listener)) listener();
        };
        const fiber = Effect.yieldNow.pipe(
            Effect.andThen(
                Effect.suspend(() => {
                    const fragments = group?.fragments?.open();
                    const state = queryMaterializer();
                    let current: { input: ReturnType<typeof state.update>; output: Result } | undefined;
                    return Stream.runForEach(changes(), (batch) =>
                        Effect.sync(() => {
                            if (running !== fiber || view.state._tag === "Closed") return;
                            const input = state.update(fragments ? fragments.apply(batch) : batch);
                            if (current?.input !== input) {
                                const { data, ...progress } = input;
                                const output = current?.input.data === data ? current.output : unwrap(data);
                                current = { input, output };
                                publish({ status: "ready", ...progress, data: output });
                            }
                            fragments?.notify();
                        })
                    );
                })
            ),
            Effect.catchCause((cause) =>
                Effect.sync(() => {
                    if (!Cause.hasInterruptsOnly(cause))
                        publish({
                            status: "error",
                            error: classifyBackendFailure("ontology.liveQuery", Cause.squash(cause)),
                        });
                })
            ),
            Effect.provideService(QueryDemandObserver, group?.diagnostics ? observe : undefined),
            Effect.runForkWith(context),
            Fiber.runIn(view)
        );
        running = fiber;
    };
    const handle: LiveQuery<Result> = {
        getSnapshot: () => {
            if (view.state._tag === "Closed") return loading;
            const shared = lookup();
            return shared && shared !== handle ? shared.getSnapshot() : snapshot;
        },
        subscribe(listener: LiveQueryListener<Result>) {
            if (view.state._tag === "Closed") return () => {};
            // Concurrent first renders can each hold an idle handle.
            // Join whichever one subscribed first.
            const shared = lookup();
            if (shared && shared !== handle) return shared.subscribe(listener);
            group?.active.set(group.key, handle);
            let previous: LiveQuerySnapshot<Result> | undefined;
            const notify = () => {
                const last = previous;
                previous = snapshot;
                if (typeof listener === "function") listener();
                else if (snapshot.status === "ready") {
                    if (last?.status !== "ready" || last.data !== snapshot.data)
                        listener.onData(snapshot.data);
                } else if (snapshot.status === "error") listener.onError(snapshot.error);
            };
            listeners.add(notify);
            if (!running) start();
            else if (typeof listener !== "function" && snapshot.status !== "loading") {
                const current = snapshot;
                queueMicrotask(() => {
                    if (view.state._tag !== "Closed" && current === snapshot && listeners.has(notify))
                        notify();
                });
            }
            return () => {
                if (!listeners.delete(notify) || listeners.size) return;
                group?.active.delete(group.key);
                const last = running;
                running = undefined;
                snapshot = loading;
                last?.interruptUnsafe();
            };
        },
    };
    return handle;
}
