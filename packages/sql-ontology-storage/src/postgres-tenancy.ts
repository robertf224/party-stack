import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import {
    Runtime,
    RuntimeError,
    RuntimePartition,
    Platform,
    type PlatformLayer,
    type RuntimeAcquisitionError,
    type RuntimeOptions,
} from "@party-stack/runtime";
import { Context, Effect, Layer, LayerMap, type Scope } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { make } from "./tables.js";

export interface PostgresTenant {
    /** Trusted host storage owner. One owner may contain many module instances. */
    readonly owner: string;
    readonly schema: string;
}
export interface PostgresPartition extends PostgresTenant {
    readonly namespace: string;
    /** Unique per instance. Suitable for blob keys and alarm addresses. */
    readonly prefix: string;
    /** Shared only within one owner and deployment binding. */
    readonly tablePrefix: string;
    readonly layout?: string;
}

const encode = new TextEncoder();
const id = (...parts: string[]) => digestBytesSync(encode.encode(JSON.stringify(parts)));
/** Also usable by a separate provisioner. Untrusted identifiers never become SQL fragments. */
export const postgresPartition = (
    scope: string,
    partition: RuntimePartition["Service"]
): PostgresPartition => {
    const prefix = "p_" + id(scope, partition.owner, partition.namespace).slice(0, 32);
    return {
        ...partition,
        schema: "ps_" + id(scope, partition.owner).slice(0, 48),
        prefix,
        tablePrefix: partition.layout
            ? "s_" + id(scope, partition.owner, partition.layout).slice(0, 32)
            : prefix,
    };
};

const failure = (cause: unknown) => new RuntimeError({ operation: "postgres.tenant", cause });

/** One connection layer per active owner, shared by all of its hot partitions.
 * Provision a dedicated login with rights only to this schema. Configure the
 * search path at connection startup for every connection in the pool.
 * No request changes session state on a connection borrowed by another tenant. */
export const postgresPlatform = <E>(options: {
    readonly scope: string;
    readonly connect: (tenant: PostgresTenant) => Layer.Layer<SqlClient.SqlClient, E>;
    /** Supply scoped bytes, keys and optionally a durable alarm. The tables
     * prefix is also a convenient key for partitioning an external bucket. */
    readonly resources: (
        partition: PostgresPartition
    ) => Effect.Effect<Omit<RuntimeOptions, "tables">, RuntimeAcquisitionError, Scope.Scope>;
}): PlatformLayer =>
    Layer.unwrap(
        Effect.gen(function* () {
            if (!options.scope) return yield* failure("A database environment scope is required.");
            const connections = yield* LayerMap.make((owner: string) => {
                const { schema } = postgresPartition(options.scope, { owner, namespace: "" });
                return Layer.effect(
                    SqlClient.SqlClient,
                    Effect.gen(function* () {
                        const client = yield* SqlClient.SqlClient;
                        if (!client.onDialectOrElse({ pg: () => true, orElse: () => false }))
                            return yield* failure("Expected PostgreSQL.");
                        // Fail closed before any application DDL, including when the
                        // requested schema is absent and PostgreSQL silently skips it.
                        const [check] = yield* client.withoutTransforms()<{ scoped: boolean }>`
                SELECT current_schema()::text = ${schema}
                   AND current_setting('search_path') = ${schema}
                   AND NOT r.rolsuper
                   AND NOT r.rolcreaterole
                   AND has_schema_privilege(current_schema(), 'CREATE') AS scoped
                  FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
            `.pipe(Effect.mapError(failure));
                        if (check?.scoped !== true)
                            return yield* failure("Expected a schema-scoped PostgreSQL role.");
                        return client;
                    })
                ).pipe(Layer.provide(Layer.fresh(options.connect({ owner, schema }))));
            });
            return Platform.layer(
                Layer.effect(
                    Runtime,
                    Effect.gen(function* () {
                        const partition = postgresPartition(options.scope, yield* RuntimePartition);
                        const connection = yield* connections
                            .contextEffect(partition.owner)
                            .pipe(
                                Effect.mapError((cause) =>
                                    cause instanceof RuntimeError ? cause : failure(cause)
                                )
                            );
                        const client = Context.get(connection, SqlClient.SqlClient);
                        const tables = yield* make({
                            prefix: partition.tablePrefix,
                            instance: partition.layout ? partition.namespace : undefined,
                        }).pipe(Effect.provideService(SqlClient.SqlClient, client));
                        return yield* Runtime.make({ ...(yield* options.resources(partition)), tables });
                    })
                )
            );
        })
    );
