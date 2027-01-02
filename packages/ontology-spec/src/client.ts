import type { AttachmentReader, EffectAttachmentReader } from "./attachments.js";
import type { TypedOntology, Value } from "./author.js";
import type { ContractIR, ModuleImports, OntologyReferenceTargets, ModuleContract } from "./composition.js";
import type { HttpMethod } from "./egress.js";
import type { QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "./query/typed.js";
import type { EgressReference, OntologyReference } from "./utils/values.js";
import type { Effect, Scope } from "effect";

type Selection = AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Inputs<Q> = [QueryInputs<Q>] extends [never] ? [] : [options: { readonly inputs: QueryInputs<Q> }];
type Values = Record<string, unknown>;
type Caller<O extends OntologyDefinition> = Readonly<NonNullable<O["context"]>>;

/** Read operations shared by functions and replicas. A function borrows
 * an authorized view for the invocation. Each query reads a snapshot. */
export interface OntologyClient<O extends OntologyDefinition = OntologyDefinition> {
    readonly effect: EffectOntologyClient<O>;
    query<const Q extends Selection>(query: Q, ...args: Inputs<Q>): Promise<QueryResult<Q>>;
    query(document: QueryDocument, options?: { readonly inputs?: Values }): Promise<Values>;
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Promise<OntologyClient<Child>>;
}

export interface EffectOntologyClient<O extends OntologyDefinition = OntologyDefinition, E = unknown> {
    query<const Q extends Selection>(query: Q, ...args: Inputs<Q>): Effect.Effect<QueryResult<Q>, E>;
    query(document: QueryDocument, options?: { readonly inputs?: Values }): Effect.Effect<Values, E>;
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Effect.Effect<EffectOntologyClient<Child, E>, E, Scope.Scope>;
}

type Targets<IR> = string extends OntologyReferenceTargets<IR> ? never : OntologyReferenceTargets<IR>;
/** A property-selected dependency has no fixed instance in the environment.
 * Its handle must be read under the caller's policy. */
export type ModuleEnvironment<I extends ModuleImports, IR, E = {}> = {
    readonly [K in Exclude<keyof I, Targets<IR>>]: I[K] extends ModuleContract
        ? OntologyReference<
              ContractIR<I[K]>["id"] & string,
              ContractIR<I[K]> extends TypedOntology<infer O extends OntologyDefinition>
                  ? O
                  : OntologyDefinition
          >
        : never;
} & InputEnvironment<E>;

export type InputEnvironment<E> = {
    readonly [K in keyof E]: E[K] extends { ir: { kind: "egressReference" } }
        ? EgressReference<K & string>
        : E[K] extends Value
          ? E[K]["Type"]
          : EgressReference<K & string>;
};

export interface EgressRequest {
    readonly method?: HttpMethod;
    readonly headers?: HeadersInit;
    readonly body?: BodyInit | null;
    readonly signal?: AbortSignal;
}
/** Application data only. Authentication, the final URL and close reasons
 * stay inside the provider. A clean close is reported as null. */
export type WebSocketMessage = string | Uint8Array;
export interface EffectWebSocketChannel<E = unknown> {
    send(message: WebSocketMessage): Effect.Effect<void, E>;
    receive(): Effect.Effect<WebSocketMessage | null, E>;
    close(): Effect.Effect<void, E>;
}
export interface WebSocketChannel {
    send(message: WebSocketMessage): Promise<void>;
    receive(): Promise<WebSocketMessage | null>;
    close(): Promise<void>;
}
export interface EffectEgressClient<E = unknown> {
    /** Revalidate the grant before delivering cached or buffered data. */
    readonly check: Effect.Effect<void, E>;
    webSocket(path: string): Effect.Effect<EffectWebSocketChannel<E>, E, Scope.Scope>;
    fetch(path: string, options?: EgressRequest): Effect.Effect<Response, E>;
}
export interface EgressClient {
    check(): Promise<void>;
    webSocket(path: string): Promise<WebSocketChannel>;
    fetch(path: string, options?: EgressRequest): Promise<Response>;
}

/** Egress access is available only in the trusted execution scope. Serializing
 * a handle or syncing a connection row never creates a client-side proxy. */
export interface EffectFunctionOntologyClient<
    O extends OntologyDefinition = OntologyDefinition,
    E = unknown,
> extends EffectOntologyClient<O, E> {
    readonly attachments: EffectAttachmentReader<E>;
    readonly egress: {
        open(reference: EgressReference): Effect.Effect<EffectEgressClient<E>, E, Scope.Scope>;
    };
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Effect.Effect<EffectFunctionOntologyClient<Child, E>, E, Scope.Scope>;
}
export interface FunctionOntologyClient<
    O extends OntologyDefinition = OntologyDefinition,
> extends OntologyClient<O> {
    readonly effect: EffectFunctionOntologyClient<O>;
    readonly attachments: AttachmentReader;
    readonly egress: { open(reference: EgressReference): Promise<EgressClient> };
    open<Child extends OntologyDefinition>(
        reference: OntologyReference<string, Child>
    ): Promise<FunctionOntologyClient<Child>>;
}

/** Identity at the last reference hop. Two properties may grant access to
 * the same instance. This value belongs to an invocation, never to its store. */
export type ParentObject = Pick<NonNullable<OntologyReference["source"]>, "objectType" | "primaryKey">;
/** Only the identity and request fields declared by this ontology reach its
 * handlers. Parent identity belongs to the invocation and never to a cache. */
export interface HandlerEnvironment<O extends OntologyDefinition, Env> {
    readonly user: "user" extends keyof Caller<O> ? Caller<O>["user"] : undefined;
    readonly session: Omit<Caller<O>, "user">;
    readonly parentObject: ParentObject | null;
    readonly env: Env;
}
/** The handler starts in the current ontology. open(ref) returns a view
 * with the same operations, scoped to the referenced ontology. */
export interface FunctionContext<IR extends TypedOntology, I extends ModuleImports = {}, E = {}>
    extends HandlerEnvironment<IR["Type"], ModuleEnvironment<I, IR, E>>, FunctionOntologyClient<IR["Type"]> {}
