import { objectRead } from "@party-stack/ontology-backend/query";
import { Effect, Stream } from "effect";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Key, Row } from "@party-stack/ontology-storage";
import type { Scope } from "effect";

/** Keep the tests' stores in row form, but speak the same public query
 * protocol as any other replica. A bridge must never drive upstream reads
 * from the local mirror or mistake a projection for a whole object. */
export function mirrorReplica(source: {
    readonly ir: ReplicaService["ir"];
    readonly readSubset: ReplicaService["readSubset"];
    readonly rows: (subset: ObjectSubset) => Stream.Stream<
        {
            revision: number;
            reset: boolean;
            rows: readonly Row<object>[];
            removed: readonly Key[];
        },
        unknown
    >;
    readonly demand: {
        readonly acquire: (
            subset: ObjectSubset,
            options?: Parameters<ReplicaService["demand"]["acquire"]>[1]
        ) => Effect.Effect<void, unknown, Scope.Scope>;
    };
}): ReplicaService {
    const liveQuery = (
        doc: Parameters<ReplicaService["liveQuery"]>[0],
        options?: Parameters<ReplicaService["liveQuery"]>[1]
    ) => {
        const read = objectRead(doc);
        if (options?.readFrom !== "local" || !read || read.select)
            throw new Error("Expected a local object query");
        return source.rows(read.subset).pipe(
            Stream.map(({ rows, removed, reset, revision }) => ({
                revision,
                reset,
                completeness: "local",
                roots: {
                    rows: {
                        kind: "rows",
                        removed,
                        rows: rows.map(({ key, value }, i) => ({
                            key,
                            value: { value },
                            after: rows[i - 1]?.key ?? null,
                        })),
                    },
                },
            }))
        );
    };
    return {
        ir: source.ir,
        readSubset: source.readSubset,
        liveQuery,
        demand: {
            acquire: (...args: Parameters<typeof source.demand.acquire>) =>
                Effect.map(source.demand.acquire(...args), () => ({ revision: 0 })),
        },
    } as unknown as ReplicaService;
}
