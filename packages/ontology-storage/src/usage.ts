import { Effect } from "effect";
import { cursorOf } from "./query/evaluate.js";
import { utf8Bytes } from "./storage/values.js";
import type { Table, Cursor } from "./model.js";
import type { ReadTransaction } from "./tables.js";

/** Measure logical payloads on inspection/maintenance, without adding write-side
 * counters or locks.
 *
 * By default a row's size is the UTF-8 length of its stored encoding, and a measurement sums
 * those where the rows are stored (`ReadTransaction.storedBytes`): no row is read into memory or
 * decoded, so measuring costs a small fraction of reading the tables. A custom `size` needs each
 * value, so it scans in bounded pages within the caller's read snapshot.
 */
export const tableUsage = (options: {
    readonly tables: () => readonly Table<unknown>[];
    readonly size?: (table: Table<unknown>, value: unknown) => number;
}) => {
    const custom = options.size;
    const size = custom ?? ((table, value) => utf8Bytes(table.encode(value)));
    const scan = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const byTable: Record<string, number> = {};
        for (const table of options.tables()) {
            let after: Cursor | undefined;
            let used = 0;
            for (;;) {
                const rows = yield* tx.query(table, { after, limit: 128 });
                for (const row of rows) used += custom!(table, row.value);
                if (rows.length < 128) break;
                after = cursorOf(rows.at(-1)!, {});
            }
            byTable[table.name] = used;
        }
        return byTable;
    });
    const measure = Effect.fnUntraced(function* (tx: ReadTransaction) {
        const byTable = custom ? yield* scan(tx) : yield* tx.storedBytes(options.tables());
        let bytes = 0;
        for (const used of Object.values(byTable)) bytes += used;
        return { bytes, byTable };
    });
    return {
        measure,
        total: (tx: ReadTransaction) => measure(tx).pipe(Effect.map((result) => result.bytes)),
        /** One value's share of a measurement, for callers that subtract what they remove. */
        size,
    };
};
