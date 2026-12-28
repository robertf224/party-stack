import { Effect } from "effect";
import { ownedQuery } from "./owned.js";
import { runSubscription } from "./runner.js";
import type { Subscriber } from "./types.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { AnyTypedQuery, QueryResult, TypedQuery } from "@party-stack/ontology-spec/query";

type Query = AnyTypedQuery | Record<string, AnyTypedQuery>;
type Options<Row, E> = Omit<Subscriber<Row, E>, "query">;
type Handle<Row, E> = ReturnType<typeof runSubscription<Row, E>>;
type Select<Q extends Query, Row> = (
    read: Effect.Effect<QueryResult<Q>, unknown>
) => Effect.Effect<readonly Row[], unknown>;

/** Trusted in-process maintenance. Use a stable name within the runtime.
 * The caller owns the scope and supplies an idempotent handler. For
 * end-user work use onEnter/onSchedule and the subscribe action operator. */
export function subscribeToQuery<Row, E>(
    owner: OwnedBackendService,
    options: Options<Row, E> & { readonly query: TypedQuery<Row[]>; readonly rows?: never }
): Handle<Row, E>;
/** Compute membership from a full snapshot, e.g. combine several roots under
 * one application lock. The engine retains the query's clock dependencies. */
export function subscribeToQuery<Q extends Query, Row, E>(
    owner: OwnedBackendService,
    options: Options<Row, E> & { readonly query: Q; readonly rows: Select<Q, Row> }
): Handle<Row, E>;
export function subscribeToQuery<Q extends Query, Row, E>(
    owner: OwnedBackendService,
    options: Options<Row, E> & { readonly query: Q; readonly rows?: Select<Q, Row> }
) {
    const { query, rows: select, ...rest } = options;
    if (!select) return runSubscription({ ...rest, query: ownedQuery(owner, query as TypedQuery<Row[]>) });
    const source = ownedQuery(owner, query, (state) => [state]);
    const read = Effect.gen(function* () {
        const snapshot = yield* Effect.cached(source.read);
        const rows = yield* select(Effect.map(snapshot, (value) => value.rows[0]!));
        const { next } = yield* snapshot;
        return { rows, next };
    });
    return runSubscription({ ...rest, query: { observe: source.observe, read } });
}
