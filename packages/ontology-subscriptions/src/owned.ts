import { maintainFromStorage } from "@party-stack/ontology-backend/owned";
import { planScheduledRead as planRead, type QueryWrites } from "@party-stack/ontology-backend/query";
import {
    compileQuery,
    type AnyTypedQuery,
    type QueryResult,
    type TypedQuery,
} from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import type { ObservedQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService, QueryMaintenance } from "@party-stack/ontology-backend/owned";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

/** Compile once for both execution and write dependency tracking. */
export function ownedQuery<Row>(backend: OwnedBackendService, query: TypedQuery<Row[]>): ObservedQuery<Row>;
export function ownedQuery<Q extends AnyTypedQuery | Record<string, AnyTypedQuery>, Row>(
    backend: OwnedBackendService,
    query: Q,
    select: (result: QueryResult<Q>) => readonly Row[]
): ObservedQuery<Row>;
export function ownedQuery<Q extends AnyTypedQuery | Record<string, AnyTypedQuery>, Row>(
    backend: OwnedBackendService,
    query: Q,
    select?: (result: QueryResult<Q>) => readonly Row[]
): ObservedQuery<Row> {
    const { document, unwrap } = compileQuery(query, { ir: backend.storage.ir });
    return ownedDocument(
        backend,
        backend,
        document,
        (result) => {
            const value = unwrap(result);
            return select ? select(value as QueryResult<Q>) : (value as Row[]);
        },
        !select
    );
}

export function ownedDocument<Row>(
    owner: OwnedBackendService,
    backend: OntologyBackendService,
    document: QueryDocument,
    project: (value: Record<string, unknown>) => readonly Row[],
    targetedReads: boolean,
    authorized?: QueryMaintenance
): ObservedQuery<Row> {
    const { read, watch, incremental } = planRead(backend.query, owner.storage.ir, document, project);
    const root = document.select[0];
    const local = backend === owner && !owner.storage.ir.context && !owner.storage.ir.policy;
    const plan = authorized ?? maintainFromStorage(owner.storage, { ir: owner.storage.ir });
    return {
        read,
        observe: (invalidate, changed) =>
            Effect.flatMap(Runtime, ({ tables }) =>
                owner.storage.observeWrites(watch ?? document, {
                    tables,
                    inTransaction: changed ?? (() => invalidate),
                })
            ),
        incremental:
            incremental &&
            targetedReads &&
            root?.kind === "sub" &&
            root.value.cardinality === "many" &&
            (local || authorized)
                ? (key) => {
                      const maintain = plan(document);
                      // Query changes use physical row identities. A subscription
                      // identifies occurrences by a selected field (which may move).
                      const ids = new Map<Key, string>();
                      const rows = new Map<string, Row>();
                      return Effect.fnUntraced(function* (
                          writes: Effect.Effect<
                              QueryWrites | null,
                              import("@party-stack/ontology-backend").BackendError
                          >,
                          due: readonly string[]
                      ) {
                          const batch = yield* maintain(writes);
                          if (!batch) return yield* read;
                          if (batch.reset) {
                              ids.clear();
                              rows.clear();
                          }
                          const change = batch.roots[root.value.name];
                          const dirty = new Set(due);
                          if (change?.kind === "value")
                              return { rows: project({ [root.value.name]: change.value }) };
                          if (change) {
                              // Remove old bindings together before adding new ones.
                              // Two rows may swap identities in the same commit.
                              for (const id of [...change.removed, ...change.rows.map((r) => r.key)]) {
                                  const prior = ids.get(id);
                                  if (prior !== undefined) {
                                      dirty.add(prior);
                                      rows.delete(prior);
                                      ids.delete(id);
                                  }
                              }
                              const selected = project({
                                  [root.value.name]: change.rows.map((r) => r.value),
                              });
                              for (const [i, row] of selected.entries()) {
                                  const id = key(row);
                                  if (!id || typeof id !== "string" || rows.has(id))
                                      return yield* Effect.fail(
                                          new Error("Duplicate or invalid subscription identity.")
                                      );
                                  ids.set(change.rows[i]!.key, id);
                                  rows.set(id, row);
                                  dirty.add(id);
                              }
                          }
                          return {
                              rows: [...dirty].flatMap((k) => (rows.has(k) ? [rows.get(k)!] : [])),
                              keys: batch.reset ? undefined : [...dirty],
                          };
                      });
                  }
                : undefined,
    };
}
