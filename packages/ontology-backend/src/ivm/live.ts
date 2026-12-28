import { Effect, Queue, Stream } from "effect";
import { CurrentExecutionContext } from "../policy.js";
import { resultChanges } from "../queryChanges.js";
import { validateMaintenance } from "../queryPlanner.js";
import { committedQuery, mergeWrites, type QueryWrites, type QueryMaintenance } from "./committed.js";
import type { OwnedStorageService } from "../owned.js";
import type { BackendQuery, MaintainQuery } from "../query.js";
import type { InputSource } from "./inputPlan.js";

export function maintainFromStorage(storage: OwnedStorageService, source: InputSource): QueryMaintenance {
    return (document, compile) => {
        const maintain = compile(source);
        return (changes) =>
            storage.read(
                (tx) => Effect.flatMap(changes, (writes) => maintain({ ir: source.ir, ...tx }, writes)),
                { ir: source.ir, document }
            );
    };
}

/** Live and durable readers share an incremental plan. A scoped reader
 * buffers only dirty identities and wakes after commit. It needs neither a
 * receipt nor a journal. A projected view supplies its own authorized reader. */
export function liveFromStorage(
    storage: OwnedStorageService,
    query: BackendQuery,
    source: InputSource,
    authorized?: QueryMaintenance
): MaintainQuery {
    return validateMaintenance(source.ir, (document, settings) => {
        // The bounded reader enforces limits before accepting a snapshot.
        if (settings?.readLimits) return;
        return Stream.unwrap(
            Effect.gen(function* () {
                const queue = yield* Queue.sliding<void>(1);
                const plan =
                    authorized ??
                    maintainFromStorage(storage, {
                        ...source,
                        context: (yield* CurrentExecutionContext) ?? source.context,
                    });
                const maintain = plan(document, (source) =>
                    committedQuery(source, document, settings?.inputs)
                );
                const diff = resultChanges();
                let pending: QueryWrites | null = null;
                yield* storage.observeWrites(document, {
                    afterCommit: (writes) =>
                        Effect.suspend(() => {
                            pending = mergeWrites(pending, writes) ?? null;
                            return Effect.asVoid(Queue.offer(queue, undefined));
                        }),
                });
                let incremental = true;
                const read = Effect.gen(function* () {
                    const changes = pending;
                    pending = [];
                    if (incremental) {
                        const result = yield* maintain(
                            Effect.sync(() => mergeWrites(changes, pending) ?? null)
                        );
                        if (result) return result;
                        incremental = false;
                    }
                    return diff(yield* query(document, settings));
                });
                return Stream.concat(Stream.make(undefined), Stream.fromQueue(queue)).pipe(
                    Stream.mapEffect(() => read),
                    Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0)
                );
            })
        );
    });
}
