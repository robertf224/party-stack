import { and, field, gte, lte } from "@party-stack/ontology-storage";
import { Runtime } from "@party-stack/runtime";
import { Effect, Clock } from "effect";
import type { Table } from "@party-stack/ontology-storage/tables";

/** One ordered deadline index and one scheduler entry for a whole collection of
 * subscriptions. A signal with no deadline can only be activated by a write.
 * -1 puts an invalidation ahead of timers even at the test clock's epoch. */
export const deadlineQueue = Effect.fnUntraced(function* <S extends { managedAt?: number }>(
    table: Table<S>,
    name: string
) {
    const { tables, scheduler } = yield* Runtime;
    const deadline = field("managedAt");
    const orderBy = [{ field: deadline }];
    yield* tables.ensureIndex(table, { name: "managedAt", field: deadline });
    const indexed = gte(deadline, -1);
    const next = Effect.map(tables.query(table, { where: indexed, orderBy, limit: 1 }), ([first]) =>
        first?.value.managedAt === undefined ? null : Math.max(0, first.value.managedAt)
    );
    const due = (now: number, limit: number) =>
        tables.query(table, {
            where: and(indexed, lte(deadline, now)),
            orderBy,
            limit,
        });
    const attach = (
        deliver: (key: string, signal: S, now: number) => Effect.Effect<unknown, unknown>,
        drain = false
    ) =>
        scheduler.register(name, {
            next,
            runDue: Effect.gen(function* () {
                // Even a receiver that immediately schedules another delivery gets
                // a finite budget. A separate ready owner gets its turn first.
                let budget = 32;
                do {
                    const now = yield* Clock.currentTimeMillis;
                    const ready = yield* due(now, budget);
                    if (!ready.length) return;
                    for (const row of ready) yield* deliver(String(row.key), row.value, now);
                    budget -= ready.length;
                } while (drain && budget > 0);
            }),
        });
    return { next, due, attach };
});
