import type { TypedOntology } from "./author.js";
import type { ContractIR, ModuleImports, OntologyReferenceTargets } from "./composition.js";
import type { QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "./query/typed.js";
import type { OntologyReference } from "./utils/values.js";
import type { Effect, Scope } from "effect";

type Selection = AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Inputs<Q> = [QueryInputs<Q>] extends [never] ? [] : [options: { readonly inputs: QueryInputs<Q> }];
type Values = Record<string, unknown>;
type Caller<O extends OntologyDefinition> = Readonly<NonNullable<O["context"]>>;

/** The read operations common to a query function and a replica. A function
 * borrows the current read transaction. It cannot enqueue or commit actions. */
export interface OntologyClient<O extends OntologyDefinition = OntologyDefinition> {
    readonly context: Caller<O>;
    readonly effect: EffectOntologyClient<O>;
    query<const Q extends Selection>(query: Q, ...args: Inputs<Q>): Promise<QueryResult<Q>>;
    query(document: QueryDocument, options?: { readonly inputs?: Values }): Promise<Values>;
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Promise<OntologyClient<Child>>;
}

export interface EffectOntologyClient<O extends OntologyDefinition = OntologyDefinition> {
    query<const Q extends Selection>(query: Q, ...args: Inputs<Q>): Effect.Effect<QueryResult<Q>, unknown>;
    query(document: QueryDocument, options?: { readonly inputs?: Values }): Effect.Effect<Values, unknown>;
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Effect.Effect<EffectOntologyClient<Child>, unknown, Scope.Scope>;
}

type Targets<IR> = string extends OntologyReferenceTargets<IR> ? never : OntologyReferenceTargets<IR>;
/** A property-selected dependency has no fixed instance in the environment.
 * Its handle must be read under the caller's policy. */
export type ModuleEnvironment<I extends ModuleImports, IR> = {
    readonly [K in Exclude<keyof I, Targets<IR>>]: OntologyReference<
        ContractIR<I[K]>["id"] & string,
        ContractIR<I[K]> extends TypedOntology<infer O extends OntologyDefinition> ? O : OntologyDefinition
    >;
};

export interface FunctionContext<IR extends TypedOntology, I extends ModuleImports = {}> {
    readonly context: Caller<IR["Type"]>;
    readonly env: ModuleEnvironment<I, IR>;
    readonly ontology: OntologyClient<IR["Type"]>;
}
