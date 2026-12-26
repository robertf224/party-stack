import { configurationError, storageError } from "@party-stack/ontology-storage/driver";
import { Effect } from "effect";
import type { OrderedIndex } from "./columns.js";
import type { SqlClient } from "effect/sql/SqlClient";

// Verify the relation and exact key semantics. Matching a name or the
// number of attributes alone could accept a partial or descending index.
export const inspectIndex = Effect.fnUntraced(function* (
    sql: SqlClient,
    table: string,
    name: string,
    { columns, nullsFirst, lengths }: OrderedIndex,
    schema?: string
) {
    const order = JSON.stringify(
        columns.map((k, j) =>
            lengths?.[j]
                ? [true, "COALESCE(cardinality(" + k + "), 0)", false]
                : [false, k, nullsFirst?.includes(k) ?? false]
        )
    );
    const [record] = yield* sql<{ matches: boolean; ready: boolean; correct_order: boolean }>`
            SELECT c.relkind='i' AND t.relname=${table} AND t.relnamespace=n.oid
               AND am.amname='btree' AND i.indnkeyatts=i.indnatts
               AND i.indpred IS NULL AND NOT i.indisunique AND NOT i.indisprimary
               AND NOT i.indisexclusion AND NOT i.indisreplident AS matches,
               i.indisvalid AND i.indisready AND i.indislive AS ready,
               (SELECT jsonb_agg(jsonb_build_array(
                     i.indkey[j]=0,
                     CASE WHEN i.indkey[j]=0 THEN pg_catalog.pg_get_indexdef(c.oid,j+1,false) ELSE a.attname::text END,
                     pg_catalog.pg_index_column_has_property(c.oid, j+1, 'nulls_first')
                 ) ORDER BY j)
                FROM generate_series(0,i.indnkeyatts-1) j
                LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[j]
                JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[j]
                WHERE op.opcdefault AND pg_catalog.pg_index_column_has_property(c.oid,j+1,'asc')
                  AND (CASE WHEN i.indkey[j]=0 THEN i.indcollation[j]=0 ELSE NOT a.attisdropped AND i.indcollation[j]=a.attcollation END)) = ${order}::jsonb AS correct_order
            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            LEFT JOIN pg_catalog.pg_index i ON i.indexrelid=c.oid
            LEFT JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
            LEFT JOIN pg_catalog.pg_am am ON am.oid=c.relam
            WHERE c.relname=${name} AND n.nspname=COALESCE(${schema ?? null}::text,current_schema()::text)`.pipe(
        Effect.mapError((cause) => storageError("sql", "postgres-index", cause, cause.isRetryable))
    );
    if (!record) return "absent" as const;
    if (!record.matches || !record.correct_order)
        return yield* configurationError(
            "postgres-index",
            "An existing relation does not match the requested index."
        );
    return record.ready ? ("ready" as const) : ("invalid" as const);
});
