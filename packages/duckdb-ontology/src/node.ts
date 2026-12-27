import { BackendError } from "@party-stack/ontology-backend";
import { Effect } from "effect";
import type { DuckDbExecutor } from "./index.js";
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";

/** An executor over an in-process `@duckdb/node-api` connection. */
export const nodeExecutor = (connection: DuckDBConnection): DuckDbExecutor => ({
    execute: (statement) =>
        Effect.tryPromise({
            try: async () => {
                const reader = await connection.runAndReadAll(
                    statement.sql,
                    statement.params as DuckDBValue[]
                );
                return reader.getRowObjectsJS() as Record<string, unknown>[];
            },
            catch: (cause) =>
                new BackendError({
                    operation: "duckdb.execute",
                    kind: "Internal",
                    message: cause instanceof Error ? cause.message : "DuckDB query failed.",
                    retryable: false,
                }),
        }),
});

export { makeDuckDbTables, type DuckDbTablesOptions } from "./tables.js";
