import { queryData } from "@party-stack/ontology-backend";
import { maintainFromStorage } from "@party-stack/ontology-backend/owned";
import { durableSelection, planScheduledRead as planRead } from "@party-stack/ontology-backend/query";
import {
    compileQuery,
    type AnyTypedQuery,
    type QueryResult,
    type TypedQuery,
} from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { fingerprint } from "./identity.js";
import type { ObservedQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService, QueryMaintenance } from "@party-stack/ontology-backend/owned";
import type { StateBinding } from "@party-stack/ontology-backend/query";
import type { QueryDocument } from "@party-stack/ontology-spec";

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
        !select,
        // This helper is exclusively for trusted maintenance on the raw
        // owner. A creator-bound handle receives its own projected reader.
        !select && !backend.readLimits && !backend.storage.ir.context
            ? maintainFromStorage(backend.storage, { ir: backend.storage.ir })
            : undefined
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
    const { read, watch } = planRead(
        (doc, options) => queryData(backend, doc, options),
        owner.storage.ir,
        document,
        project
    );
    const root = document.select[0];
    const local =
        backend === owner && !owner.readLimits && !owner.storage.ir.context && !owner.storage.ir.policy;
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
            targetedReads &&
            root?.kind === "sub" &&
            root.value.cardinality === "many" &&
            (local || authorized)
                ? (identify, binding) => {
                      const state = subscriptionState(binding, owner, document);
                      return (writes, due) =>
                          plan(
                              document,
                              durableSelection(document, undefined, { ...state, identify, project, due })
                          )(writes).pipe(
                              Effect.flatMap((result) => (result ? Effect.succeed(result) : read))
                          );
                  }
                : undefined,
    };
}

export const subscriptionScope = (name: string) => JSON.stringify(["subscription", name]);

// A handle's principal, key and definition are immutable. The registration
// cannot be reassigned, and replacing the handle retires its state.
export function subscriptionState(
    binding: Pick<StateBinding, "tables" | "scope">,
    owner: OwnedBackendService,
    document: QueryDocument
) {
    return { ...binding, contract: fingerprint([1, owner.sourceId, owner.storage.ir, document]) };
}
