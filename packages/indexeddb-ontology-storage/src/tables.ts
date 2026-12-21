import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import {
    makeTables,
    INDEX_BACKFILL_BATCH_SIZE,
    storageError,
    transactionError,
    type DriverTransaction,
    type Range,
    type StoredRow,
} from "@party-stack/ontology-storage/driver";
import { queryRows } from "@party-stack/ontology-storage/planner";
import { Tables, OntologyStorageError } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Exit, Layer, Option, Stream } from "effect";
import { installMultiEntry, indexOperations } from "./multiEntry.js";

const nativeStores = ["rows", "definitions"];

const error = (operation: string, cause: unknown) => storageError("indexeddb", operation, cause);
interface TransactionRequests {
    readonly schedule: (work: () => void, count?: number) => void;
    /** Synchronous request creation failures do not abort IDB automatically. */
    readonly fail: (error: OntologyStorageError) => void;
    readonly watch: <A>(request: IDBRequest<A>, success: () => void, failure: () => void) => void;
}
function request<A>(
    make: () => IDBRequest<A>,
    requests: TransactionRequests
): Effect.Effect<A, OntologyStorageError> {
    return Effect.callback((resume) => {
        let cancelled = false;
        requests.schedule(() => {
            if (cancelled) return;
            try {
                const req = make();
                requests.watch(
                    req,
                    () => resume(Effect.succeed(req.result)),
                    () => resume(Effect.fail(error("request", req.error)))
                );
            } catch (cause) {
                const failure = cause instanceof OntologyStorageError ? cause : error("request", cause);
                requests.fail(failure);
                resume(Effect.fail(failure));
            }
        });
        return Effect.sync(() => {
            cancelled = true;
        });
    });
}
export interface Options {
    readonly databaseName: string;
}
const open = Effect.fnUntraced(function* (platform: IndexedDb.IndexedDb, options: Options) {
    const req = yield* Effect.try({
        try: () => platform.indexedDB.open(options.databaseName, 3),
        catch: (cause) => error("open", cause),
    });
    return yield* Effect.callback<IDBDatabase, OntologyStorageError>((resume) => {
        let cancelled = false;
        req.onupgradeneeded = ({ oldVersion }) => {
            if (cancelled) {
                req.transaction!.abort();
                return;
            }
            const db = req.result;
            if (oldVersion === 0) {
                db.createObjectStore("rows", { keyPath: ["table", "key"] }).createIndex("table", "table");
                db.createObjectStore("definitions", { keyPath: ["table", "name"] }).createIndex(
                    "table",
                    "table"
                );
            }
            installMultiEntry(req.transaction!, oldVersion, platform.IDBKeyRange);
        };
        req.onsuccess = () => {
            if (cancelled) {
                req.result.close();
                return;
            }
            req.result.onversionchange = () => req.result.close();
            resume(Effect.succeed(req.result));
        };
        req.onerror = () => resume(Effect.fail(error("open", req.error)));
        req.onblocked = () => {
            cancelled = true;
            resume(Effect.fail(error("open", "Database upgrade is blocked by another connection")));
        };
        return Effect.sync(() => {
            cancelled = true;
            // A pending open cannot be cancelled. Abort any version change
            // already underway and refuse a later onupgradeneeded callback.
            try {
                req.transaction?.abort();
            } catch {
                /* Already committed. */
            }
        });
    });
});
function rawTransaction(
    tx: IDBTransaction,
    keyRange: typeof IDBKeyRange,
    isActive: () => boolean,
    requests: TransactionRequests
): DriverTransaction {
    const run = <A>(make: () => IDBRequest<A>) =>
        isActive()
            ? request(() => {
                  if (!isActive()) throw transactionError("Closed", "Transaction is closed.");
                  return make();
              }, requests)
            : Effect.fail(transactionError("Closed", "Transaction is closed."));
    // Submit independent requests in one active native event. Keep a bounded
    // number in flight without starting one fiber for every row. The shared
    // request lifetime still covers cancellation, errors and transaction yields.
    type Watch = <A>(request: IDBRequest<A>, accept?: (value: A) => void) => void;
    const group = (size: number, issue: (watch: Watch) => void) =>
        Effect.callback<void, OntologyStorageError>((resume) => {
            let stopped = false;
            requests.schedule(() => {
                if (stopped) return;
                let remaining = size;
                const fail = (cause: unknown) => {
                    if (stopped) return;
                    stopped = true;
                    const failure = cause instanceof OntologyStorageError ? cause : error("request", cause);
                    requests.fail(failure);
                    resume(Effect.fail(failure));
                };
                const watch: Watch = (request, accept) =>
                    requests.watch(
                        request,
                        () => {
                            if (stopped) return;
                            accept?.(request.result);
                            if (--remaining === 0) resume(Effect.void);
                        },
                        () => fail(request.error)
                    );
                try {
                    if (!isActive()) throw transactionError("Closed", "Transaction is closed.");
                    issue(watch);
                } catch (cause) {
                    fail(cause);
                }
            }, size);
            return Effect.sync(() => {
                stopped = true;
            });
        });
    const pages = Effect.fnUntraced(function* (
        length: number,
        issue: (rows: IDBObjectStore, watch: Watch, i: number) => void
    ) {
        for (let from = 0; from < length; from += 128) {
            const end = Math.min(from + 128, length);
            yield* group(end - from, (watch) => {
                const rows = tx.objectStore("rows");
                for (let i = from; i < end; i++) issue(rows, watch, i);
            });
        }
    });
    const bounds = (table: string, after?: string) =>
        keyRange.bound(after === undefined ? [table] : [table, after], [table, []], after !== undefined);
    const count = (n?: number) => (n !== undefined && n <= 0xffffffff ? n : undefined);
    const rowPage = Effect.fnUntraced(function* (
        table: string,
        { after, limit, offset = 0 }: { after?: string; limit?: number; offset?: number }
    ) {
        if (limit === 0) return [];
        // Advance over keys only. Structured cloning large values just to throw them
        // away would make the cost of a deep page depend on payload size.
        if (offset > 0) {
            const skipped = yield* run(() =>
                tx.objectStore("rows").getAllKeys(bounds(table, after), count(offset))
            );
            if (skipped.length < offset) return [];
            after = (skipped[offset - 1] as [string, string])[1];
        }
        return yield* run(
            () => tx.objectStore("rows").getAll(bounds(table, after), count(limit)) as IDBRequest<StoredRow[]>
        );
    });
    const indexBounds = (table: string, index: string, range: Range) => {
        const lower =
            range.after && range.direction !== "desc"
                ? [table, index, range.after.value, range.after.key]
                : range.lower === undefined
                  ? [table, index]
                  : [table, index, range.lower, ...(range.lowerOpen ? [[]] : [])];
        const upper =
            range.after && range.direction === "desc"
                ? [table, index, range.after.value, range.after.key]
                : range.upper === undefined
                  ? [table, index, []]
                  : [table, index, range.upper, ...(range.upperOpen ? [] : [[]])];
        return keyRange.bound(
            lower,
            upper,
            (!!range.after && range.direction !== "desc") || !!range.lowerOpen,
            (!!range.after && range.direction === "desc") || !!range.upperOpen
        );
    };
    const raw: DriverTransaction = {
        query: (table, indexes, query, useIndex) => queryRows(raw, table, indexes, query, useIndex),
        ...indexOperations(
            tx,
            run,
            (values) => pages(values.length, (rows, watch, i) => watch(rows.put(values[i]!))),
            (keys) => pages(keys.length, (rows, watch, i) => watch(rows.delete(keys[i]!))),
            keyRange,
            indexBounds
        ),
        get: (table, key) =>
            run(() => tx.objectStore("rows").get([table, key]) as IDBRequest<StoredRow | undefined>),
        getMany: Effect.fnUntraced(function* (table, keys) {
            const result = new Array<StoredRow | undefined>(keys.length);
            yield* pages(keys.length, (rows, watch, i) =>
                watch(rows.get([table, keys[i]!]) as IDBRequest<StoredRow | undefined>, (row) => {
                    result[i] = row;
                })
            );
            return result;
        }),
        lastKey: (table) =>
            run(() => tx.objectStore("rows").openKeyCursor(bounds(table), "prev")).pipe(
                Effect.map((cursor) => (cursor ? (cursor.key as [string, string])[1] : undefined))
            ),
        keys: (table, options) =>
            run(() =>
                tx.objectStore("rows").getAllKeys(bounds(table, options.after), count(options.limit))
            ).pipe(Effect.map((keys) => keys.map((key) => (key as [string, string])[1]))),
        rows: (table) =>
            run(() => tx.objectStore("rows").index("table").getAll(table) as IDBRequest<StoredRow[]>),
        rowPage,
        scanRows: (table) =>
            Stream.paginate(undefined as string | undefined, (after) =>
                rowPage(table, { after, limit: INDEX_BACKFILL_BATCH_SIZE }).pipe(
                    Effect.map(
                        (rows) =>
                            [
                                rows,
                                rows.length === INDEX_BACKFILL_BATCH_SIZE
                                    ? Option.some(rows.at(-1)!.key)
                                    : Option.none<string | undefined>(),
                            ] as const
                    )
                )
            ),
    };
    return raw;
}
/** Acquires and closes a database in the caller's Effect scope. */
export const make = Effect.fnUntraced(function* (options: Options) {
    const platform = yield* IndexedDb.IndexedDb;
    const db = yield* Effect.acquireRelease(open(platform, options), (db) => Effect.sync(() => db.close()));
    return makeTables({
        transaction: (mode, body) =>
            Effect.useSpan("IndexedDB.transaction", { attributes: { operation: mode } }, (span) =>
                Effect.uninterruptibleMask((restore) =>
                    Effect.gen(function* () {
                        const clock = yield* Clock.Clock;
                        let requests = 0;
                        const event = (stage: string) =>
                            span.event("indexeddb.transaction", clock.currentTimeNanosUnsafe(), {
                                diagnostic: true,
                                stage,
                                count: requests,
                            });
                        const tx = yield* Effect.try({
                            try: () => db.transaction(nativeStores, mode),
                            catch: (cause) =>
                                transactionError("Backend", "Cannot start IndexedDB transaction", cause),
                        });
                        let active = true;
                        let pulse = true;
                        let failed: OntologyStorageError | undefined;
                        let started = false;
                        let inEvent = false;
                        let inFlight = 0;
                        let sentinelPending = false;
                        const pending: (() => void)[] = [];
                        const done = new Promise<boolean>((resolve) => {
                            tx.oncomplete = () => {
                                active = false;
                                resolve(true);
                            };
                            tx.onabort = () => {
                                active = false;
                                for (const work of pending.splice(0)) work();
                                resolve(false);
                            };
                        });
                        const duringEvent = (work: () => void) => {
                            const previous = inEvent;
                            inEvent = true;
                            try {
                                for (const waiting of pending.splice(0)) waiting();
                                work();
                            } finally {
                                // Real requests keep IDB alive themselves. Only a fiber that
                                // suspended without issuing another request needs a sentinel.
                                keepAlive();
                                inEvent = previous;
                            }
                        };
                        // Keep the transaction alive across Effect scheduler/IO yields.
                        // Normal request continuations issue their next operation directly
                        // inside the active IDB event, without an intervening sentinel read.
                        const keepAlive = () => {
                            if (!pulse || !active || inFlight || sentinelPending) return;
                            sentinelPending = true;
                            const req = tx.objectStore("rows").get(["", ""]);
                            req.onsuccess = () => {
                                sentinelPending = false;
                                duringEvent(() => {
                                    if (!started) {
                                        started = true;
                                        event("active");
                                    }
                                });
                            };
                        };
                        keepAlive();
                        const result = yield* Effect.exit(
                            restore(
                                Effect.suspend(() =>
                                    body(
                                        rawTransaction(tx, platform.IDBKeyRange, () => active, {
                                            fail: (cause) => {
                                                failed ??= cause;
                                            },
                                            schedule: (work, count = 1) => {
                                                requests += count;
                                                if (inEvent) work();
                                                else pending.push(work);
                                            },
                                            watch: (request, success, failure) => {
                                                inFlight++;
                                                request.onsuccess = () => {
                                                    inFlight--;
                                                    duringEvent(success);
                                                };
                                                request.onerror = () => {
                                                    inFlight--;
                                                    // An uncancelled native IDB error aborts the
                                                    // transaction after this callback returns.
                                                    pulse = false;
                                                    duringEvent(failure);
                                                };
                                            },
                                        })
                                    )
                                )
                            )
                        );
                        event("body-complete");
                        pulse = false;
                        // A quota or cloning exception may occur partway through
                        // a batch. Catching the error inside the caller's Effect
                        // must never commit requests that came before it.
                        if (Exit.isFailure(result) || failed) {
                            if (active) {
                                // A request failure may already have started aborting.
                                try {
                                    tx.abort();
                                } catch {
                                    /* onabort still determines completion */
                                }
                            }
                            yield* Effect.promise(() => done);
                            if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
                            return yield* failed!;
                        }
                        // The final sentinel drains, then IDB commits automatically.
                        // Explicit commit() here could itself run in an inactive task.
                        const committed = yield* Effect.promise(() => done);
                        if (!committed)
                            return yield* Effect.fail(
                                transactionError("Backend", "IndexedDB transaction aborted", tx.error)
                            );
                        return result.value;
                    })
                )
            ),
    });
});
/** Supply IndexedDb.layerWindow in browsers, or an injected platform for tests. */
export const layer = (options: Options) => Layer.effect(Tables, make(options));
