import { Table } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, RcMap, Semaphore, Stream } from "effect";
import { queryMaterializer, type LiveQueryBatch } from "../queryChanges.js";
import { complete } from "../queryProgress.js";
import { committedQuery, maintainedResults, type QueryMaintenance } from "./committed.js";
import { sharedReadScope } from "./interests.js";
import type { OwnedStorageService } from "../owned.js";
import type { MaintainQuery } from "../query.js";
import type { Projection } from "./authorized.js";
import type { ObserveInputs } from "./live.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

const requests = Table.make<{
    readonly audience: string;
    readonly document: QueryDocument;
    readonly inputs?: Record<string, unknown>;
}>({ name: "live.request" });
const frames = Table.make<LiveQueryBatch>({ name: "live.frame" });

/** One registration and reducer for a current answer. Only a reader that
 * actually needs a frame drives it. Nobody waits for a slow consumer, and
 * nobody keeps its history. Never capture the opener's context or guard. */
const makeView = Effect.fnUntraced(function* (
    observe: ObserveInputs,
    key: string,
    inTransaction: Effect.Effect<boolean>
) {
    const { document, inputs } = requests.decode(key);
    const acquire = observe(document)!;
    const mutex = yield* Semaphore.make(1);
    const rows = queryMaterializer();
    let dirty = true;
    let refresh = true;
    let version = 0;
    let latest: string | undefined;
    let baseline: string | undefined;
    let reduce: ReturnType<typeof committedQuery> | undefined;
    let signal = yield* Deferred.make<void>();
    const invalidate = Effect.sync(() => {
        dirty = true;
        Deferred.doneUnsafe(signal, Effect.void);
    });
    const take = yield* acquire(() => invalidate);
    return (plan: QueryMaintenance) => {
        let seen = 0;
        const maintain = plan(document, ({ ir }) => (reduce ??= committedQuery({ ir }, document, inputs)));
        const wait = Effect.flatMap(inTransaction, (privateSnapshot) =>
            privateSnapshot || dirty || seen !== version ? Effect.void : Deferred.await(signal)
        );
        const read = mutex.withPermit(
            Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    if (dirty) {
                        // Detach before opening the snapshot. A commit during the
                        // read schedules another pass, even if no results changed.
                        dirty = false;
                        const pending = take();
                        const result = yield* restore(
                            maintain(refresh ? Effect.succeed(null) : pending)
                        ).pipe(
                            Effect.onError(() => {
                                // Cancellation or a denied reader must not consume a
                                // change on behalf of the remaining subscribers.
                                refresh = true;
                                return invalidate;
                            })
                        );
                        if (!result) {
                            // A residual predicate or a dynamic mask needs the
                            // ordinary per-session snapshot executor.
                            yield* invalidate;
                            return;
                        }
                        refresh = false;
                        if (result.batch.reset || Object.keys(result.batch.roots).length) {
                            rows.apply(result.batch);
                            latest = frames.encode(result.batch);
                            baseline = result.batch.reset ? latest : undefined;
                            version++;
                        }
                        // Keep the old notification signalled while a read is in
                        // flight. A reader arriving in that window must queue behind
                        // the snapshot instead of waiting for another commit.
                        if (!dirty) signal = Deferred.makeUnsafe<void>();
                    }
                    if (!latest) return;
                    if (seen === version) return { batch: { ...complete, reset: false, roots: {} } };
                    const batch =
                        seen && seen + 1 === version
                            ? latest
                            : (baseline ??= frames.encode(rows.reset(complete)));
                    seen = version;
                    // Public results are mutable, including nested typed values.
                    return { batch: frames.decode(batch) };
                })
            )
        );
        // Do not wait for the shared reader while holding a transaction: the
        // reader may itself be waiting for this transaction to finish.
        return maintainedResults(
            wait,
            Effect.flatMap(inTransaction, (active) => (active ? Effect.succeed(undefined) : read))
        );
    };
});

type Pool = Effect.Success<ReturnType<typeof makePool>>;
const pools = new WeakMap<OwnedStorageService, Pool>();

const makePool = Effect.fnUntraced(function* (observe: ObserveInputs, inTransaction: Effect.Effect<boolean>) {
    const views = yield* RcMap.make({ lookup: (key: string) => makeView(observe, key, inTransaction) });
    return (key: string, plan: QueryMaintenance) =>
        Stream.unwrap(
            Effect.gen(function* () {
                // A transaction can see private uncommitted edits. It must not
                // initialize or advance a view borrowed by another caller.
                if (yield* inTransaction) return Stream.empty;
                const read = yield* RcMap.get(views, key);
                return read(plan);
            })
        );
});

/** The authority owns the map. Its entries exist only for the lifetimes of
 * active streams. Proxies and compositions have no such shared revision. */
export const installViewPool = Effect.fnUntraced(function* (
    storage: OwnedStorageService,
    observe: ObserveInputs,
    inTransaction: Effect.Effect<boolean>
) {
    pools.set(storage, yield* makePool(observe, inTransaction));
});

export function shareReads(
    storage: OwnedStorageService,
    projection: Projection,
    plan: QueryMaintenance
): MaintainQuery | undefined {
    const open = pools.get(storage);
    if (!open) return;
    return (document, settings) => {
        const audience = sharedReadScope(projection, document);
        if (!audience) return;
        return open(requests.encode({ audience, document, inputs: settings?.inputs }), plan);
    };
}
