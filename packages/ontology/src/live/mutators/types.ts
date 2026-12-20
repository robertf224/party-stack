import type { OntologyObject, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "@party-stack/ontology-spec/query";

export interface OntologyPropertyChange {
    path: string[];
    value: unknown;
}

/** Reads share the action or function's snapshot, including writes already made
 * by this handler. They cannot open a connection or acquire replica demand. */
export interface OntologyReadTx {
    get(objectType: string, key: string | number): Promise<OntologyObject | undefined>;
    query<const Q extends AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>>(
        query: Q,
        ...args: [QueryInputs<Q>] extends [never] ? [] : [options: { readonly inputs: QueryInputs<Q> }]
    ): Promise<QueryResult<Q>>;
    query(
        document: QueryDocument,
        options?: { readonly inputs?: Record<string, unknown> }
    ): Promise<Record<string, unknown>>;
}

export interface OntologyMutatorTx extends OntologyReadTx {
    mutate: Record<
        string,
        {
            create(object: Record<string, unknown>): Promise<void>;
            update(
                key: string | number,
                changes: Record<string, unknown> | OntologyPropertyChange[]
            ): Promise<void>;
            delete(key: string | number): Promise<void>;
        }
    >;
}

export type OntologyMutator = (options: {
    tx: OntologyMutatorTx;
    args: Record<string, unknown>;
    context: Record<string, unknown>;
}) => unknown;

export type OntologyMutatorRegistry = Record<string, OntologyMutator>;

export type OntologyFunctionHandler = (options: {
    tx: OntologyReadTx;
    args: Record<string, unknown>;
    context: Record<string, unknown>;
}) => unknown;

export type OntologyFunctionRegistry = Record<string, OntologyFunctionHandler>;
