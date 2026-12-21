import { Clock, Effect, Schema } from "effect";
import { Table, type Index, type ReadTable } from "./model.js";
import { caseInsensitiveIndex } from "./query/evaluate.js";
import type { StoredIndex } from "./driver/index.js";
import type { Transaction } from "./tables.js";

/** Advisory, scoped to one physical build. Key bytes are a logical estimate
 * at creation, excluding the database's page, tuple and compression overhead. */
export const QueryIndexUsage = Schema.Struct({
    id: Schema.String,
    builtAt: Schema.Finite,
    buildMs: Schema.Finite,
    rowsAtBuild: Schema.Int,
    keysAtBuild: Schema.Int,
    keyBytesAtBuild: Schema.Int,
    lastUsedAt: Schema.Finite,
    reads: Schema.Int,
    rowsReturned: Schema.Int,
});
export type QueryIndexUsage = typeof QueryIndexUsage.Type;
export interface IndexInfo extends Index {
    /** Absent for all explicit, constraint and schema indexes. */
    readonly usage?: QueryIndexUsage;
}

export interface IndexMaintenance {
    /** Minimum idle time since the last observed read or demand. Defaults to seven days. */
    readonly maxIdleMs?: number;
    /** Maximum drops in this transaction. Zero only checkpoints use. */
    readonly limit?: number;
    /** The host may retain indexes required by long-lived readers. */
    readonly keep?: ReadonlySet<string>;
}

export const defaultIndexIdleMs = 7 * 24 * 60 * 60 * 1000;

/** One bounded cache per Tables service. Counters are diagnostics. Competing
 * processes can coalesce reads, but never move the last observed time back.
 * A new build gets a fresh ID, even if its name and clock are unchanged. */
export function indexActivity() {
    const recent = new Map<string, QueryIndexUsage>();
    const current = (usage: QueryIndexUsage) => {
        const pending = recent.get(usage.id);
        if (!pending) return usage;
        return {
            ...usage,
            lastUsedAt: Math.max(usage.lastUsedAt, pending.lastUsedAt),
            reads: Math.max(usage.reads, pending.reads),
            rowsReturned: Math.max(usage.rowsReturned, pending.rowsReturned),
        };
    };
    const touch = (usage: QueryIndexUsage, now: number, rows?: number) => {
        const prior = current(usage);
        recent.delete(prior.id);
        if (recent.size >= 4096) recent.delete(recent.keys().next().value!);
        recent.set(prior.id, {
            ...prior,
            lastUsedAt: Math.max(prior.lastUsedAt, now),
            reads: prior.reads + (rows === undefined ? 0 : 1),
            rowsReturned: prior.rowsReturned + (rows ?? 0),
        });
    };
    const observations = (indexes: readonly StoredIndex[]) => {
        if (!indexes.some((i) => i.usage)) return;
        const used = new Set<string>();
        return {
            use: (name: string) => {
                used.add(name);
            },
            record: (rows: number) =>
                !used.size
                    ? Effect.void
                    : Effect.map(Clock.currentTimeMillis, (now) => {
                          for (const { name, usage } of indexes)
                              if (usage && (used.has(name) || used.has(caseInsensitiveIndex(name))))
                                  touch(usage, now, rows);
                      }),
        };
    };
    return { current, touch, observations };
}

const sweepPosition = Table.make<number>({ name: "party-stack:storage:index-sweeps" });

/** Check up to eight tables and drop at most one index. The cursor commits
 * with the drop. Even an owner evicted after every alarm reaches the tail. */
export function indexSweep(
    owner: string,
    tables: Iterable<readonly [string, ReadTable<unknown>]>,
    maxIdleMs?: number
) {
    const list = [...tables];
    return Effect.fnUntraced(function* (
        tx: Pick<Transaction, "maintainIndexes" | "get" | "put">,
        keep?: ReadonlyMap<string, ReadonlySet<string>>
    ) {
        if (!list.length) return;
        const start =
            list.length === 1
                ? 0
                : ((yield* tx.get(sweepPosition, owner, { forUpdate: true })) ?? 0) % list.length;
        let position = start;
        let removed;
        for (let i = 0; i < Math.min(list.length, 8); i++) {
            const [name, table] = list[position]!;
            position = (position + 1) % list.length;
            const dropped = yield* tx.maintainIndexes(table, { maxIdleMs, limit: 1, keep: keep?.get(name) });
            if (dropped.length) {
                removed = { objectType: name, index: dropped[0]! };
                break;
            }
        }
        if (position !== start) yield* tx.put(sweepPosition, owner, position);
        return removed;
    });
}
