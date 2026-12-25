import type { TypedOntology } from "./author.js";
import type { ContractIR, ModuleImports, OntologyReferenceTargets, ModuleContract } from "./composition.js";
import type { QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { NetworkAccess, NetworkMethod } from "./network.js";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "./query/typed.js";
import type { NetworkReference, OntologyReference } from "./utils/values.js";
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
    readonly [K in Exclude<keyof I, Targets<IR>>]: I[K] extends NetworkAccess
        ? NetworkReference<K & string>
        : I[K] extends ModuleContract
          ? OntologyReference<
                ContractIR<I[K]>["id"] & string,
                ContractIR<I[K]> extends TypedOntology<infer O extends OntologyDefinition>
                    ? O
                    : OntologyDefinition
            >
          : never;
};

export interface NetworkRequest {
    readonly method?: NetworkMethod;
    readonly headers?: HeadersInit;
    readonly body?: BodyInit | null;
    readonly signal?: AbortSignal;
}
export interface EffectNetworkClient {
    fetch(path: string, options?: NetworkRequest): Effect.Effect<Response, unknown>;
}
export interface NetworkClient {
    fetch(path: string, options?: NetworkRequest): Promise<Response>;
}

/** Network access is available only in the trusted execution scope. Serializing
 * a handle or syncing a connection row never creates a client-side proxy. */
export interface EffectFunctionOntologyClient<
    O extends OntologyDefinition = OntologyDefinition,
> extends EffectOntologyClient<O> {
    readonly networks: {
        open(reference: NetworkReference): Effect.Effect<EffectNetworkClient, unknown, Scope.Scope>;
    };
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Effect.Effect<EffectFunctionOntologyClient<Child>, unknown, Scope.Scope>;
}
export interface FunctionOntologyClient<
    O extends OntologyDefinition = OntologyDefinition,
> extends OntologyClient<O> {
    readonly effect: EffectFunctionOntologyClient<O>;
    readonly networks: { open(reference: NetworkReference): Promise<NetworkClient> };
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Promise<FunctionOntologyClient<Child>>;
}

/** Identity at the last reference hop. Two properties may grant access to
 * the same instance. This value belongs to an invocation, never to its store. */
export type ParentObject = Pick<NonNullable<OntologyReference["source"]>, "objectType" | "primaryKey">;
export interface FunctionContext<IR extends TypedOntology, I extends ModuleImports = {}> {
    readonly parentObject: ParentObject | null;
    readonly context: Caller<IR["Type"]>;
    readonly env: ModuleEnvironment<I, IR>;
    readonly ontology: FunctionOntologyClient<IR["Type"]>;
}
