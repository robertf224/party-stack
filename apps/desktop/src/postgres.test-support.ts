import * as PgClient from "@effect/sql-pg/PgClient";
import { MemoryBlobBytesStore } from "@party-stack/runtime";
import { postgresPlatform } from "@party-stack/sql-ontology-storage/postgres-tenancy";
import { Effect, Layer, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";

// Test fixture only, using the same disposable database as the SQL suite.
// Only the provisioner has DDL privileges outside an individual tenant.
export function testPostgres(url: string) {
    return Layer.unwrap(
        Effect.gen(function* () {
            const admin = yield* SqlClient.SqlClient;
            const scope = crypto.randomUUID();
            const roles = new Map<string, string>();
            yield* Effect.addFinalizer(() =>
                Effect.forEach([...roles.keys()], (schema) =>
                    Effect.gen(function* () {
                        yield* admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
                        yield* admin.unsafe(`DROP ROLE "${schema}"`);
                    })
                ).pipe(Effect.orDie)
            );
            return postgresPlatform({
                scope,
                connect: ({ schema }) =>
                    Layer.unwrap(
                        Effect.gen(function* () {
                            if (!roles.has(schema)) {
                                const password = crypto.randomUUID();
                                yield* admin.unsafe(`CREATE ROLE "${schema}" LOGIN PASSWORD '${password}'`);
                                roles.set(schema, password);
                                yield* admin.unsafe(`CREATE SCHEMA "${schema}" AUTHORIZATION "${schema}"`);
                            }
                            const endpoint = new URL(url);
                            endpoint.username = schema;
                            endpoint.password = roles.get(schema)!;
                            return PgClient.layer({
                                url: Redacted.make(endpoint.href),
                                startupParameters: { search_path: schema },
                                maxConnections: 3,
                            });
                        })
                    ),
                resources: () => Effect.succeed({ blobBytes: new MemoryBlobBytesStore() }),
            });
        })
    ).pipe(Layer.provide(PgClient.layer({ url: Redacted.make(url) })));
}
