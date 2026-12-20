import type { ReplicaService } from "@party-stack/ontology-replica";
import type {
    ReplicaConfiguration,
    ReplicaOptions,
    DemandPolicy,
    ReplicaMonitor,
} from "@party-stack/ontology-replica";
import type { OntologyDefinition } from "@party-stack/ontology-spec";
import type { Encrypted } from "@party-stack/ontology-spec/values";
import type { TraceStore, TraceRecordingMode } from "@party-stack/runtime/tracing";
import type { DbClient } from "@tanstack/db";
export type { OntologyDefinition } from "@party-stack/ontology-spec";
import { MemoryRuntime, Runtimes, type RuntimesLayer } from "@party-stack/runtime";
import { Effect, Exit, Scope, Layer } from "effect";
import { makeOntologyResource } from "../runtime/resource.js";
import type { LiveOntologyAction } from "./actions/createLiveOntologyAction.js";
import type { LiveOntologyAttachments } from "./attachments/createLiveOntologyAttachments.js";
import type { OntologyMutatorRegistry } from "./mutators/types.js";
import type { OntologyCollection } from "./objects/types.js";
import type { OntologyOutbox } from "./outbox/types.js";
import type { OntologyPins, OntologySystem } from "./pins.js";
import type { ConnectionMonitor } from "@party-stack/connect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { BackendError } from "@party-stack/ontology-backend";
import type { OntologyClient, OntologyServerClient } from "@party-stack/ontology-server/rpc";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "@party-stack/ontology-spec/query";
import type { Runtime } from "@party-stack/runtime";

export type { LiveOntologyAction, LiveOntologyActionOptions } from "./actions/createLiveOntologyAction.js";
export type { LiveOntologyAttachments } from "./attachments/createLiveOntologyAttachments.js";
export type { OntologyCollection } from "./objects/types.js";

export type LiveOntologyWriteVisibility = "confirmed" | "optimistic";

export type LiveOntologyOutboxFailureStrategy = "pause" | "discard-all";

export type LiveOntologyOutboxOptions = NonNullable<ReplicaConfiguration["outbox"]>;

export interface LiveOntologyWrites {
    defaultVisibility?: LiveOntologyWriteVisibility;
    mutators?: OntologyMutatorRegistry;
    outbox?: LiveOntologyOutboxOptions;
}

type OntologyContext<Ontology extends OntologyDefinition> = Ontology extends {
    context: infer Context extends Record<string, unknown>;
}
    ? Context
    : Record<string, unknown>;

export interface LiveOntologyCallOptions {
    /** Aborting stops waiting and cancels the call at its source, where the source can. */
    readonly signal?: AbortSignal;
}
export type LiveOntologyFunction<
    Parameters extends Record<string, unknown> = Record<string, unknown>,
    Return = unknown,
> = (parameters: Parameters, options?: LiveOntologyCallOptions) => Promise<Return>;

export type LiveOntologyObjects<
    ObjectTypes extends OntologyDefinition["objectTypes"] = OntologyDefinition["objectTypes"],
> = {
    readonly [ObjectTypeName in keyof ObjectTypes]: OntologyCollection<ObjectTypes[ObjectTypeName]>;
};

type CallInputs<Call extends { parameters: Record<string, unknown> }> = Call extends {
    inputParameters: infer Input extends Record<string, unknown>;
}
    ? Input
    : Call["parameters"];

export type LiveOntologyActions<ActionTypes extends OntologyDefinition["actionTypes"]> = {
    [ActionTypeName in keyof ActionTypes]: LiveOntologyAction<
        ActionTypes[ActionTypeName]["parameters"],
        ActionTypes[ActionTypeName] extends { returnType: infer Return } ? Return : unknown,
        CallInputs<ActionTypes[ActionTypeName]>
    >;
};

export type LiveOntologyFunctions<Functions extends OntologyDefinition["functions"]> = {
    [FunctionName in keyof Functions]: LiveOntologyFunction<
        CallInputs<Functions[FunctionName]>,
        Functions[FunctionName]["returnType"]
    >;
};

export interface LiveQueryPlan {
    /** A single typed root returns its selected data directly. Raw documents
     * and named query groups return a record keyed by root name. */
    readonly single: boolean;
    readonly document: QueryDocument;
    readonly demands: readonly import("@party-stack/ontology-backend/subset").CompiledSubset[];
}
export interface OntologyDiagnostics {
    readonly label?: string;
    readonly role?: "host" | "replica";
    readonly location?: string;
    /** Active physical scans for a snapshot produced by this view. Inspecting
     * a result never opens a reader or extends the lifetime of its demand. */
    readonly queryPlan?: (snapshot: object) => LiveQueryPlan | undefined;
    readonly replica: ReplicaMonitor;
    readonly traces?: TraceStore;
    readonly parent?: OntologyDiagnostics;
}

export interface DecryptOptions {
    /** Default false: bypass the persistent decrypted-value cache. True permits a device-encrypted
     * copy when the response is bound to this ciphertext (see the documented Foundry assumption).
     * Cached device copies are removed with their replica rows.
     */
    readonly cache?: boolean;
    readonly signal?: AbortSignal;
}
export interface LiveOntologyDefinitionStatus {
    /**
     * `"stale"`: the server now has a different definition than the one this view opened with.
     * The view keeps working against cached data, but new rows and changed types need a reopen.
     * `OntologyProvider` reopens it automatically.
     */
    readonly status: "current" | "stale";
    readonly error?: BackendError;
}
/** Synchronous status for UI stores (`useSyncExternalStore`). */
export interface LiveOntologyDefinition {
    readonly get: () => LiveOntologyDefinitionStatus;
    /** Calls `listener` when the status changes; returns an unsubscribe function. */
    readonly subscribe: (listener: () => void) => () => void;
}
export interface LiveOntologyQueryOptions extends LiveQueryOptions {
    readonly signal?: AbortSignal;
}
/** A typed query's options: its inputs are required, and typed, when it reads any. */
export type LiveOntologyTypedQueryOptions<Q> = [QueryInputs<Q>] extends [never]
    ? [options?: Omit<LiveOntologyQueryOptions, "inputs">]
    : [options: Omit<LiveOntologyQueryOptions, "inputs"> & { readonly inputs: QueryInputs<Q> }];
export type QueryProgress = import("@party-stack/ontology-replica").QueryProgress;
export type LiveQueryOptions = import("@party-stack/ontology-replica").ReplicaLiveQueryOptions;
export type LiveQuerySnapshot<Result> =
    | { readonly status: "loading" }
    | ({ readonly status: "ready"; readonly data: Result } & QueryProgress)
    | { readonly status: "error"; readonly error: BackendError };
export type LiveQueryListener<Result> =
    | (() => void)
    | {
          readonly onData: (result: Result) => void;
          readonly onError: (error: BackendError) => void;
      };
export interface LiveQuery<Result> {
    /** Stable identity until the result changes. Safe to pass to useSyncExternalStore. */
    readonly getSnapshot: () => LiveQuerySnapshot<Result>;
    /** The first subscriber starts demand and the last unsubscribe releases it. */
    readonly subscribe: (listener: LiveQueryListener<Result>) => () => void;
}
/** A selected value within a live row. Its parent owns the demand.
 * Subscribing to a field or reading its snapshot never opens a new query. */
export interface FragmentRef<T> {
    readonly getSnapshot: () => { readonly data: T };
    readonly subscribe: (listener: () => void) => () => void;
}
export interface ListFragmentRef<T> extends FragmentRef<T[]> {
    readonly initialLimit?: number;
    /** Same predicate, order and projection, bound to this parent only. */
    readonly withLimit: (limit: number) => LiveQuery<T[]>;
}

export type FragmentField<Q> = QueryResult<Q> extends readonly (infer R)[] ? keyof R & string : never;
export type FragmentOptions<Q, K extends FragmentField<Q>> = Omit<
    NonNullable<LiveTypedOptions<Q>[0]>,
    "readFrom"
> & {
    readonly readFrom?: "replica" | "local";
    readonly fragments: readonly K[];
};
export type FragmentRows<Q, K extends FragmentField<Q>> =
    QueryResult<Q> extends readonly (infer R)[]
        ? {
              [P in keyof R]: P extends K
                  ? R[P] extends (infer T)[]
                      ? ListFragmentRef<T>
                      : FragmentRef<R[P]>
                  : R[P];
          }[]
        : never;

export type LiveTypedOptions<Q> = [QueryInputs<Q>] extends [never]
    ? [options?: Omit<LiveQueryOptions, "inputs">]
    : [options: Omit<LiveQueryOptions, "inputs"> & { readonly inputs: QueryInputs<Q> }];

export type LiveOntologyDecrypt = <A>(value: Encrypted<A>, options?: DecryptOptions) => Promise<A>;

export interface LiveOntology<Ontology extends OntologyDefinition = OntologyDefinition> {
    /** Scoped source-collection and query-identity owner. Supply to React's DbProvider or query options.
     * The current TanStack release does not register browser hook queries for client cleanup.
     */
    readonly dbClient: DbClient;
    readonly ir: OntologyIR;
    /** Whether the server still serves `ir`. Reopen the view when it becomes stale. */
    readonly definition: LiveOntologyDefinition;
    readonly context: OntologyContext<Ontology>;
    /** Lazy typed collections. Consuming queries acquire upstream subset demand. */
    readonly objects: LiveOntologyObjects<Ontology["objectTypes"]>;
    /** Lazy cache inspection. These collections retain/observe local visible rows without upstream demand. */
    readonly cachedObjects: LiveOntologyObjects<Ontology["objectTypes"]>;
    traces?: TraceStore;
    diagnostics?: OntologyDiagnostics;
    readonly replica: ReplicaService;
    actions: LiveOntologyActions<Ontology["actionTypes"]>;
    functions: LiveOntologyFunctions<Ontology["functions"]>;
    /**
     * Run once. By default, read committed results directly without caching. Use
     * readFrom "replica" for visible rows with pull-through, or "local" to inspect
     * only resident rows. For groups, choose committed or local reads.
     *
     * Pass a typed query from the generated `query`, or a record of them to run together, and it
     * resolves to their result type, requiring the inputs they read. A Query IR document resolves
     * to its selected values.
     */
    query: {
        <const Q extends AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>>(
            query: Q,
            ...options: LiveOntologyTypedQueryOptions<Q>
        ): Promise<QueryResult<Q>>;
        (document: QueryDocument, options?: LiveOntologyQueryOptions): Promise<Record<string, unknown>>;
    };
    /**
     * Keep a typed query, a record of queries or a query document current on this replica.
     * The first result waits for the rows the query needs. Subsequent changes include local
     * optimistic edits. Grouped documents default to committed source results.
     * Use readFrom "local" to group just the rows already on this device.
     */
    readonly liveQuery: {
        <const Q extends AnyTypedQuery, const K extends FragmentField<Q>>(
            query: Q,
            options: FragmentOptions<Q, K>
        ): LiveQuery<FragmentRows<Q, K>>;
        <const Q extends AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>>(
            query: Q,
            ...options: LiveTypedOptions<Q>
        ): LiveQuery<QueryResult<Q>>;
        (document: QueryDocument, options?: LiveQueryOptions): LiveQuery<Record<string, unknown>>;
    };
    attachments: LiveOntologyAttachments<Ontology>;
    /** Explicit decryption of a top-level encrypted property handle. Ordinary queries never decrypt.
     * A provider that only decrypts the property's current value may return a newer value than this
     * handle; without identity evidence that response is never cached, even with cache:true.
     */
    decrypt: LiveOntologyDecrypt;
    outbox: OntologyOutbox;
    /** Named offline downloads: bind a family with `pins({ name, query, attachments })`. */
    readonly pins: OntologyPins;
    /** The view's system ontology: downloads, and the status of the replica its data syncs through
     * (query `Replica` with systemQuery, one row). */
    readonly system: OntologySystem;
    cleanup: () => Promise<void>;
}

interface LiveOntologySettings<Context extends Record<string, unknown>> {
    id?: string;
    live?: boolean;
    /** Opt-in devtools trace history or a live-only diagnostic feed. */
    traceRecording?: TraceRecordingMode;
    demand?: DemandPolicy;
    cache?: ReplicaOptions["cache"];
    writes?: LiveOntologyWrites;
    context?: Context;
    authentication?: ConnectionMonitor;
    label?: string;
    /**
     * What the view's local replica does when its stored cache was written under a different
     * definition (see `makeReplica`). Defaults to `"reset"` for a view fed by a client, so a
     * reopened view clears only the types that changed, and `"error"` otherwise.
     */
    onDefinitionChange?: "reset" | "error";
    /**
     * How many rows a live query on `objects` may load to answer itself, as a multiple of its own
     * `offset + limit`, when the source cannot apply its sort or filter. At least 1; never more
     * than `maxUnboundedRows` unless the query asks for more. A query that needs more fails with
     * `NotImplemented`. Defaults to the source's own `readLimits` (over RPC too), else `Infinity`.
     */
    maxOverfetchFactor?: number;
    /**
     * How many rows a live query on `objects` may load when it has no limit, or none the source
     * can apply. A nonnegative integer, or `Infinity` to load every matching row. Defaults to the
     * source's own `readLimits` (over RPC too), such as a Foundry backend's 10,000, else
     * `Infinity`. Rows named by primary key and windows the source sorts and filters itself
     * always load. See `read-limits.md`.
     */
    maxUnboundedRows?: number;
    /** Attach parent diagnostics, including for committed-only clients.
     * The endpoint must permit internal diagnostics for this caller.
     */
    parent?: { readonly label?: string; readonly location?: string };
}

interface BackendOntologyOptions<
    Context extends Record<string, unknown>,
> extends LiveOntologySettings<Context> {
    ir: OntologyIR;
    /** Borrow an acquired backend, or acquire one in the view's Scope with its Runtime. */
    backend:
        | OntologyBackendService
        | Effect.Effect<OntologyBackendService, BackendError, Scope.Scope | Runtime | Runtimes>;
    client?: never;
    ontology?: never;
}
interface ClientOntologyOptions<
    Context extends Record<string, unknown>,
> extends LiveOntologySettings<Context> {
    /** Defaults to the authenticated server definition. Supply IR to verify it matches this client. */
    ir?: OntologyIR;
    client:
        | OntologyServerClient
        | Effect.Effect<OntologyClient | OntologyServerClient, BackendError, Scope.Scope>;
    /** Select a target on a shared server client; omission selects a single-ontology endpoint. */
    ontology?: string;
    backend?: never;
}
export type LiveOntologyOptions<Context extends Record<string, unknown> = Record<string, unknown>> =
    | BackendOntologyOptions<Context>
    | ClientOntologyOptions<Context>;

export type CreateLiveOntologyOpts<Context extends Record<string, unknown> = Record<string, unknown>> =
    LiveOntologyOptions<Context> & { runtime?: RuntimesLayer };

/** Generated factories supply their IR while preserving the backend/client choice. */
export type LiveOntologyFactoryOptions<Context extends Record<string, unknown> = Record<string, unknown>> = (
    | Omit<BackendOntologyOptions<Context>, "ir">
    | Omit<ClientOntologyOptions<Context>, "ir">
) & { runtime?: RuntimesLayer };

/** SDK acquisition materializes collections only for callers requesting a view. */
export const makeLiveOntology = Effect.fn("Ontology.make")(function* <
    Ontology extends OntologyDefinition = OntologyDefinition,
    Context extends Record<string, unknown> = Record<string, unknown>,
>(opts: LiveOntologyOptions<Context>) {
    const resource = yield* makeOntologyResource<Ontology, Context>(opts);
    return yield* resource.view;
});

/** UI/SDK boundary; the native service above owns all implementation and cleanup. */
export async function createLiveOntology<
    Ontology extends OntologyDefinition = OntologyDefinition,
    Context extends Record<string, unknown> = Record<string, unknown>,
>(opts: CreateLiveOntologyOpts<Context>): Promise<LiveOntology<Ontology>> {
    const scope = Effect.runSync(Scope.make());
    try {
        const context = await Effect.runPromise(
            Layer.buildWithScope(opts.runtime ?? Runtimes.layer(MemoryRuntime.layer), scope)
        );
        const live = await Effect.runPromise(
            Scope.provide(
                makeLiveOntology<Ontology, Context>(opts).pipe(Effect.provideContext(context)),
                scope
            )
        );
        let closing: Promise<void> | undefined;
        const cleanup = () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
        return {
            ...live,
            cleanup,
        };
    } catch (cause) {
        await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
        throw cause;
    }
}
