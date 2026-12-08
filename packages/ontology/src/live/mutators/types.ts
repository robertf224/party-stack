import type { GenerateInput } from "@party-stack/ontology-backend";
import type { OntologyObject } from "@party-stack/ontology-spec";
import type { GenerateOutput, GenerateRequest } from "@party-stack/ontology-spec/models";
import type { Collection, InitialQueryBuilder } from "@tanstack/db";

export interface OntologyPropertyChange {
    path: string[];
    value: unknown;
}

export type OntologyMutatorObjects = Record<string, Collection<OntologyObject>>;

/** Prepare only the local sources required by a transaction query or keyed edit. */
export type PrepareTransactionSources = (
    types: readonly string[],
    request?: { readonly key?: string | number; readonly plan?: unknown }
) => Promise<void>;

export interface OntologyReadTx {
    query<T>(build: (query: InitialQueryBuilder, objects: OntologyMutatorObjects) => unknown): Promise<T>;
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

/** A model's generation in an authoring backend. Return the completion text, or parsed JSON for a
 * typed request; the backend checks the request before and decodes the output after. */
export type OntologyModelHandler = (options: {
    request: GenerateRequest;
    inputs: readonly GenerateInput[];
    context: Record<string, unknown>;
}) => GenerateOutput | Promise<GenerateOutput>;

export type OntologyModelRegistry = Record<string, OntologyModelHandler>;
