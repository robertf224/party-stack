import { BackendError } from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import metaOntology from "@party-stack/ontology-spec/meta";
import { Effect, Exit, Queue, Scope, Stream, SubscriptionRef } from "effect";
import { replicaController, observeReplicaRows } from "./internal.js";
import type { DefinitionSource } from "./follow.js";
import type { ReplicaService } from "./service.js";
import type { DefinitionSelection } from "@party-stack/ontology-backend/meta";
import type { QueryReader } from "@party-stack/ontology-backend/query";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Row } from "@party-stack/ontology-storage";

/** Rows in a form that compares equal exactly when they are the same rows. */
const encodeRows = (rows: readonly Row<Record<string, unknown>>[]) =>
    JSON.stringify(
        rows
            .map((row) => [String(row.key), row.value] as const)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );

/**
 * Follow the definition a meta replica describes. Each read compiles the definition from the
 * replica's local rows (as `pull` does against a backend) and demands exactly the rows it read,
 * so the metadata stays cached for an offline start and in sync while the replica runs. A change
 * to any row the last read used, or a revalidation, reads it again once all of those rows are
 * current: a sync that refreshes several types (a provider that serves each type's metadata
 * separately) reopens the replica once, under all of them.
 */
export const followMetaReplica = (
    meta: ReplicaService,
    select: DefinitionSelection = {}
): Effect.Effect<DefinitionSource> =>
    Effect.map(SubscriptionRef.make(0), (requests) => {
        // Rows the replica never synced read as none, which `pull` reports as malformed metadata.
        // While the replica cannot sync, say why instead.
        const blocked = Effect.gen(function* (): Effect.fn.Return<
            { readonly kind: "Unauthenticated" | "Unavailable"; readonly message: string } | undefined
        > {
            const status = meta.authentication?.state.status;
            if (status === "pending")
                return {
                    kind: "Unavailable",
                    message:
                        "The connection is still being established, so this Ontology's definition cannot load yet.",
                };
            if (status !== undefined && status !== "active")
                return {
                    kind: "Unauthenticated",
                    message:
                        status === "needs-auth"
                            ? "Sign in again to load this Ontology's definition."
                            : "The connection is not active, so this Ontology's definition cannot load.",
                };
            if (!(yield* meta.network.online))
                return {
                    kind: "Unavailable",
                    message: "This Ontology's definition has not been downloaded, and the device is offline.",
                };
            return undefined;
        });
        const read = Effect.fnUntraced(function* (scope: Scope.Scope) {
            // Any row change after this revision may not be reflected in what is read below.
            const revision = yield* replicaController(meta).readVisibleRevision;
            const subsets: ObjectSubset[] = [];
            // The rows each subset was read as, encoded.
            const readRows = new Map<ObjectSubset, string>();
            const reader: QueryReader = {
                ir: metaOntology,
                loadSubset: (objectType, query) => {
                    const subset = objectSubset(objectType, query);
                    subsets.push(subset);
                    // The replica's own freshness rules apply: a live one serves cached rows while
                    // it refreshes them; a one-shot one reloads rows older than its coverage age.
                    return meta.demand.acquire(subset).pipe(
                        Scope.provide(scope),
                        Effect.andThen(meta.readSubset(subset)),
                        Effect.tap((rows) => Effect.sync(() => readRows.set(subset, encodeRows(rows))))
                    );
                },
            };
            const ir = yield* pull(
                {
                    query: (document, settings) =>
                        executeQuery(document, { reader, inputs: settings?.inputs }).pipe(
                            Effect.map((result) => result.value)
                        ),
                },
                select
            ).pipe(
                Effect.catch((error) =>
                    Effect.flatMap(blocked, (reason) =>
                        Effect.fail(
                            reason
                                ? new BackendError({
                                      operation: "metadata.read",
                                      ...reason,
                                      // Signing in or reconnecting lets the follower read it again.
                                      retryable: true,
                                      cause: error,
                                  })
                                : error
                        )
                    )
                )
            );
            return { ir, revision, subsets, readRows };
        });
        const changed = (subset: ObjectSubset, revision: number, read: string | undefined) => {
            let first = true;
            return observeReplicaRows(meta, subset).pipe(
                Stream.filter((batch) => {
                    const initial = first;
                    first = false;
                    if (batch.revision <= revision) return false;
                    // The first batch is the subset as it is now: newer than the read only if
                    // something changed in between. The revision counts every subset's changes,
                    // and the read itself installs the others, so compare the rows: reading an
                    // unchanged definition again compiles the whole of it.
                    if (initial) return read === undefined || encodeRows(batch.rows) !== read;
                    return batch.reset || batch.rows.length > 0 || batch.removed.length > 0;
                })
            );
        };
        // Every row the definition was read from is current again: a change that arrives in
        // several parts (one type's metadata at a time) is complete before the definition is read.
        // A subset that cannot load now (offline, or failing) does not hold the read back.
        const settled = (subsets: readonly ObjectSubset[]) =>
            Effect.scoped(
                Effect.forEach(subsets, (subset) => meta.demand.acquire(subset, { resultType: "complete" }), {
                    concurrency: "unbounded",
                    discard: true,
                })
            ).pipe(Effect.ignore);
        // Reload every row the definition was read from, then read it again.
        const revalidate = Effect.andThen(
            meta.revalidate,
            SubscriptionRef.update(requests, (count) => count + 1)
        );
        const changes = Stream.callback<OntologyIR, BackendError>((queue) =>
            Effect.gen(function* () {
                // Demand for the rows the last emitted definition was read from.
                let held: Scope.Closeable | undefined;
                yield* Effect.addFinalizer(() => (held ? Scope.close(held, Exit.void) : Effect.void));
                while (true) {
                    const requested = yield* SubscriptionRef.get(requests);
                    const scope = yield* Scope.make();
                    const result = yield* Effect.exit(read(scope));
                    if (Exit.isFailure(result)) {
                        yield* Scope.close(scope, result);
                        return yield* Effect.failCause(result.cause);
                    }
                    const previous = held;
                    held = scope;
                    yield* Queue.offer(queue, result.value.ir);
                    if (previous) yield* Scope.close(previous, Exit.void);
                    const { revision, subsets, readRows } = result.value;
                    yield* Stream.mergeAll(
                        [
                            ...subsets.map((subset) =>
                                Stream.as(changed(subset, revision, readRows.get(subset)), undefined)
                            ),
                            SubscriptionRef.changes(requests).pipe(
                                Stream.filter((count) => count !== requested),
                                Stream.as(undefined)
                            ),
                        ],
                        { concurrency: "unbounded" }
                    ).pipe(Stream.runHead);
                    yield* settled(subsets);
                }
            })
        );
        return {
            changes,
            revalidate: () => revalidate,
        } satisfies DefinitionSource;
    });
