import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { Effect, Schema } from "effect";
import type { DocumentQuery } from "./query.js";
import type { QueryReader } from "./query.js";
import type { Key } from "@party-stack/ontology-storage";

const isGroups = Schema.is(
    Schema.Array(
        Schema.Struct({
            key: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
        })
    )
);

/** Each query, observer or replica owner has its own cache. Hints never prove coverage, and an install
 * transaction can reuse discovery's hints without calling the source. */
export function referenceKeyHints(query: DocumentQuery) {
    return cachedHints((objectType, foreignKey, limit) =>
        query({
            select: [
                sub("groups", {
                    from: { source: { objectType }, binding: "root" },
                    groupBy: {
                        binding: "group",
                        keys: [{ name: "key", expression: field("root", foreignKey) }],
                    },
                    accuracy: "exact",
                    // Allow a missing-value group plus a lookahead group.
                    page: { limit: limit + 2 },
                    select: [selectField("key", field("group", "key"))],
                }),
            ],
        })
    );
}

export function aggregateKeyHints(aggregate: NonNullable<QueryReader["aggregate"]>) {
    return cachedHints((objectType, foreignKey) =>
        aggregate(objectType, {
            keys: [{ name: "key", expression: field("row", foreignKey) }],
            measures: [],
            accuracy: "exact",
        }).pipe(
            Effect.map((result) =>
                result && !result.approximate && !result.truncated ? { groups: result.rows } : {}
            )
        )
    );
}

function cachedHints(
    read: (objectType: string, foreignKey: string, limit: number) => ReturnType<DocumentQuery>
) {
    const cache = new Map<string, readonly Key[] | undefined>();
    const referenceKeys: NonNullable<QueryReader["referenceKeys"]> = Effect.fnUntraced(
        function* (objectType, foreignKey, limit) {
            const id = JSON.stringify([objectType, foreignKey, limit]);
            if (cache.has(id)) return cache.get(id);
            const answer = yield* Effect.result(
                read(objectType, foreignKey, limit).pipe(
                    Effect.timeoutOrElse({ duration: "12 seconds", orElse: () => Effect.succeed(undefined) })
                )
            );
            if (answer._tag === "Failure") {
                // A source may decline grouping or report incomplete groups. Only the
                // optimization is optional; an authorization or transport failure is real.
                if (answer.failure.kind !== "NotImplemented" && answer.failure.kind !== "InvalidResponse")
                    return yield* answer.failure;
                cache.set(id, undefined);
                return;
            }
            // A slow source should not delay every subsequent edit or pin refresh.
            const groups = answer.success?.groups;
            if (!isGroups(groups) || groups.length >= limit + 2) {
                cache.set(id, undefined);
                return;
            }
            const keys = [...new Set(groups.flatMap((row) => (row.key == null ? [] : [row.key])))];
            const hint = keys.length <= limit ? keys : undefined;
            cache.set(id, hint);
            return hint;
        }
    );
    const cached: Pick<QueryReader, "referenceKeys"> = {
        referenceKeys: (...args) => Effect.succeed(cache.get(JSON.stringify(args))),
    };
    return { referenceKeys, cached };
}
