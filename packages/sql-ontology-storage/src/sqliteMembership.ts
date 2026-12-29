import { Effect } from "effect";
import { identifier } from "./columns.js";
import { literal } from "./compiler.js";
import type { SqlClient } from "effect/sql/SqlClient";

/** SQLite expression indexes cannot contain the rows of json_each. Materialize
 * one relation for all lazy list indexes in the shared row store. The projection
 * already contains the portable keys, so no SQL implementation of the value
 * codec is needed. Declared column layouts have their own membership relations. */
export function sqliteMembership(sql: SqlClient, prefix: string) {
    const name = prefix + "_members";
    const members = identifier(name);
    const rows = identifier(prefix + "_rows");
    const definitions = identifier(prefix + "_definitions");
    const ready = sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name=${name}`;
    const existing = `SELECT table_name FROM ${definitions} WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.multiEntry') END=1`;
    const remove = `DELETE FROM ${members} WHERE table_name=OLD.table_name AND row_key=OLD.row_key;`;
    const each = (projection: string) =>
        `json_each(${projection}) AS idx, json_each(CASE WHEN idx.type='array' THEN idx.value ELSE '[]' END) AS item`;
    const add = `INSERT INTO ${members} SELECT DISTINCT NEW.table_name,idx.key,item.value,NEW.row_key FROM ${each("NEW.projection")};`;
    // Never cache readiness outside the transaction. The first index may
    // roll back and another store may install it with the same prefix.
    const ensure = Effect.fnUntraced(function* (first?: string) {
        if ((yield* ready).length) return;
        yield* sql.unsafe(
            `CREATE TABLE ${members} (table_name TEXT NOT NULL,index_key TEXT NOT NULL,value_key TEXT NOT NULL,row_key TEXT NOT NULL, PRIMARY KEY(table_name,index_key,value_key,row_key)) WITHOUT ROWID`
        );
        yield* sql.unsafe(`CREATE INDEX ${identifier(name + "_by_row")} ON ${members} (table_name,row_key)`);
        const trigger = (suffix: string, event: string, when: string, body: string) =>
            sql.unsafe(
                `CREATE TRIGGER ${identifier(name + "_" + suffix)} AFTER ${event} ON ${rows} WHEN ${when} BEGIN ${body} END`
            );
        // Projection keys and scalar values use the portable ASCII encoding.
        // A row without a projected list requires no JSON traversal or writes.
        const before = "instr(OLD.projection,'[')";
        const after = "instr(NEW.projection,'[')";
        yield* trigger("insert", "INSERT", after, add);
        yield* trigger("delete", "DELETE", before, remove);
        yield* trigger(
            "update",
            "UPDATE OF projection",
            `OLD.projection<>NEW.projection AND (${before} OR ${after})`,
            remove + add
        );
        // The normal backfill prepares the first projection before registering
        // its definition. Older databases already list theirs in definitions.
        const tables =
            first === undefined ? existing : existing + " UNION SELECT " + literal("sqlite", first);
        yield* sql.unsafe(
            `INSERT INTO ${members} SELECT DISTINCT src.table_name,idx.key,item.value,src.row_key FROM ${rows} AS src,${each("src.projection")} WHERE src.table_name IN (${tables}) AND instr(src.projection,'[')`
        );
    });
    const upgrade = Effect.gen(function* () {
        if ((yield* ready).length || !(yield* sql.unsafe(existing + " LIMIT 1")).length) return;
        yield* sql.withTransaction(ensure());
    });
    return { name, ensure, upgrade };
}
