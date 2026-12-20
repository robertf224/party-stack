import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { querySnapshots, type ReplicaService } from "@party-stack/ontology-replica";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Cause, Effect, Fiber, Stream } from "effect";
import type {
    LiveOntology,
    LiveQuery,
    LiveQueryListener,
    LiveQuerySnapshot,
    LiveQueryOptions,
} from "./LiveOntology.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";
import type { Context, Scope } from "effect";

/** A handle shares one producer across its listeners. Merely constructing
 * it during a render acquires nothing. A closing view fences late responses. */
export function makeLiveQuery(
    acquire: Effect.Effect<ReplicaService, import("@party-stack/ontology-backend").BackendError>,
    view: Scope.Scope,
    context: Context.Context<never>
): LiveOntology["liveQuery"] {
    return function create<Result>(
        query: QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
        options?: LiveQueryOptions
    ): LiveQuery<Result> {
        const loading = { status: "loading" } as const;
        let snapshot: LiveQuerySnapshot<Result> = loading;
        const listeners = new Set<() => void>();
        let running: Fiber.Fiber<void> | undefined;
        const start = () => {
            const publish = (next: LiveQuerySnapshot<Result>) => {
                if (running !== fiber || view.state._tag === "Closed") return;
                snapshot = next;
                for (const listener of [...listeners]) if (listeners.has(listener)) listener();
            };
            const fiber = Effect.yieldNow.pipe(
                Effect.andThen(
                    Effect.flatMap(acquire, (replica) => {
                        const { document, unwrap } = isTypedQuery(query)
                            ? compileQuery(query, { ir: replica.ir })
                            : { document: query as QueryDocument, unwrap: (result: unknown) => result };
                        let current: { input: Record<string, unknown>; output: Result } | undefined;
                        return Stream.runForEach(
                            querySnapshots(replica.liveQuery(document, options)),
                            ({ data, ...progress }) =>
                                Effect.sync(() => {
                                    if (current?.input !== data)
                                        current = { input: data, output: unwrap(data) as Result };
                                    publish({ status: "ready", ...progress, data: current.output });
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
                Effect.runForkWith(context),
                Fiber.runIn(view)
            );
            running = fiber;
        };
        return {
            getSnapshot: () => snapshot,
            subscribe(listener: LiveQueryListener<Result>) {
                if (view.state._tag === "Closed") return () => {};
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
                    const last = running;
                    running = undefined;
                    snapshot = loading;
                    last?.interruptUnsafe();
                };
            },
        };
    };
}
