import { Deferred, Effect } from "effect";
import type { BackendError } from "@party-stack/ontology-backend";
import type { Key } from "@party-stack/ontology-storage";

interface Interest {
    count: number;
    signal: Deferred.Deferred<void, BackendError>;
}

/** A wait depends on its own receipt, its pending entry and the first
 * blocker. Keep one signal per observed ID. The store is still the only
 * source of the outcome, including after a restart or a parent handoff. */
export function actionWaits(tables: {
    readonly outbox: string;
    readonly completed: string;
    readonly head: string;
    readonly importedPending: string;
    readonly importedCompleted: string;
}) {
    const interests = new Map<string, Interest>();
    const watch = (id: string) =>
        Effect.acquireRelease(
            Effect.sync(() => {
                let entry = interests.get(id);
                if (!entry) {
                    entry = { count: 0, signal: Deferred.makeUnsafe() };
                    interests.set(id, entry);
                }
                entry.count++;
                return entry;
            }),
            (entry) =>
                Effect.sync(() => {
                    if (--entry.count === 0) interests.delete(id);
                })
        );
    const wake = (entry: Interest) => {
        const signal = entry.signal;
        entry.signal = Deferred.makeUnsafe();
        Deferred.doneUnsafe(signal, Effect.void);
    };
    const stop = (error: BackendError) => {
        for (const entry of interests.values()) Deferred.doneUnsafe(entry.signal, Effect.fail(error));
        interests.clear();
    };
    const attempt = () => {
        // Collect writes even if nobody is waiting yet. A reader can attach
        // after a write is staged and still see the pre-commit snapshot.
        let keys: Set<string> | undefined;
        let all = false;
        const write = (table: string, key?: Key, value?: unknown) => {
            if (all) return;
            if (table === tables.head) {
                all = true;
                return;
            }
            if (
                table !== tables.outbox &&
                table !== tables.completed &&
                table !== tables.importedPending &&
                table !== tables.importedCompleted
            )
                return;
            if (
                typeof key !== "string" ||
                (keys && keys.size >= 4096) ||
                (table === tables.outbox &&
                    value &&
                    typeof value === "object" &&
                    "state" in value &&
                    value.state === "blocked")
            ) {
                all = true;
                return;
            }
            (keys ??= new Set()).add(key);
        };
        const commit = () => {
            if (all) {
                for (const entry of interests.values()) wake(entry);
            } else if (keys) {
                for (const key of keys) {
                    const entry = interests.get(key);
                    if (entry) wake(entry);
                }
            }
        };
        return { write, commit };
    };
    return { watch, attempt, stop };
}
