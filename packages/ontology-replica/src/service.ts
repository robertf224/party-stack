import {
    BackendError,
    classifyBackendFailure,
    intersectReadLimits,
    resolveReadLimits,
    type ReadLimits,
    type BackendEncryptedValues,
} from "@party-stack/ontology-backend";
import { executeAction, resolveReadActionParameters } from "@party-stack/ontology-backend/actions";
import { queryData, referenceKeyHints } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { eq, field } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import {
    MemoryBlobBytesStore,
    Runtime,
    RuntimePartition,
    type NetworkConnectivity,
    type ResourceCapacity,
} from "@party-stack/runtime";
import { Effect, Fiber, Stream, Scope, RcMap, Data } from "effect";
import { makeActionAttachmentInputs } from "./attachments/inputs.js";
import { makeBlobManagerFromStorage } from "./attachments/manager.js";
import {
    prepareActionParameters,
    prepareFunctionParameters,
    uploadAllowanceMs,
} from "./attachments/prepare.js";
import { makeReplicaAttachments } from "./attachments/service.js";
import { makeReplicaEncryptedValues } from "./decrypt.js";
import { DEFAULT_IDLE_RETENTION_MS, makeReplicaKernel } from "./engine.js";
import { guardBackend, requestsFor } from "./guardBackend.js";
import { content, kernel, upstream } from "./internal.js";
import { liveQuery, outboxQuery, queryOnce, type LiveQueryOptions } from "./liveQuery.js";
import { makeQueryPin } from "./pins.js";
import { makeSystemControl } from "./systemControl.js";
import { pendingActionRecord, replicaStatusRecord, outboxOntology } from "./systemOntology.js";
import type { Request as ContentRequest } from "./attachments/content.js";
import type { ReplicaAttachments } from "./attachments/service.js";
import type { DemandPolicy } from "./demandCache.js";
import type { ReplicaService as KernelService } from "./engine.js";
import type { ObjectCachePolicy, ObjectCacheSweepOptions } from "./policies.js";
import type { ReplicaStatus, ReplicaUsage } from "./status.js";
import type { ReplicaPins } from "./systemControl.js";
import type {
    ConnectionLifecycle,
    ConnectionMonitor,
    ActionReceipt,
    ValidationReport,
    ActionRequest,
    OntologyBackendService,
    BackendAttachments,
} from "@party-stack/ontology-backend";
import type { ActionMutatorRegistry } from "@party-stack/ontology-backend/actions";
import type { ClientPolicy } from "@party-stack/ontology-backend/clients";
import type { DefinitionSelection } from "@party-stack/ontology-backend/meta";
import type { PendingAction, ClientSubmission } from "@party-stack/ontology-backend/protocol";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Encrypted, attachment } from "@party-stack/ontology-spec/values";
import type { Key, Row, Query } from "@party-stack/ontology-storage";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";

/** A fixed definition. The replica opens under it, and a stored cache written under a different
 * contract is handled by `onDefinitionChange`. */
export interface StaticReplicaDefinition {
    readonly kind: "static";
    readonly ir: OntologyIR;
}
/** A definition read from the meta ontology. The replica opens under the definition the metadata
 * describes and reopens behind the same handle when it changes. */
export interface DynamicReplicaDefinition {
    readonly kind: "dynamic";
    /** A metadata backend: anything that serves the meta ontology (`@party-stack/ontology-spec/meta`).
     * The replica keeps its own replica of the metadata it reads, in the same storage, so it opens
     * offline under the definition it last read and follows changes as the metadata syncs. A
     * request that fails with `SchemaMismatch` revalidates the metadata. */
    readonly meta: OntologyBackendService;
    /** The definitions to take, and app-specific edits to apply, as in `pull`. Defaults to all. */
    readonly select?: DefinitionSelection;
}
/** The definition a replica opens under: fixed, or read from metadata. See `makeReplica`'s `definition`. */
export type ReplicaDefinition = StaticReplicaDefinition | DynamicReplicaDefinition;
/** The definition a replica is open under. */
export interface ReplicaDefinitionState {
    readonly current: Effect.Effect<OntologyIR, BackendError>;
    /** The current definition first, then each one the replica reopens under. */
    readonly changes: Stream.Stream<OntologyIR, BackendError>;
}
export interface ReplicaConfiguration {
    /** Trusted server frame from dehydrateReplica. Applies only to a new namespace
     * with a matching source, definition and access scope. */
    readonly hydrate?: string;
    readonly ir: OntologyIR;
    /**
     * What to do when the stored cache was written under a different definition contract.
     * A prediction-only change replays queued actions on open without resetting cached rows
     * or coverage. An explicit migration still verifies the installed revision.
     * `"error"` (default) fails with `SchemaMismatch`. `"reset"` clears cached data when the
     * replica opens, inside its startup transaction so a failed open rolls it back. It clears
     * only object types whose own contract (properties, primary key, constraints) changed or
     * that were removed. Other types keep their rows and coverage; action, link and
     * function changes clear nothing. A change to named value types, context or policy,
     * or an unreadable stored definition, clears everything. A replica fed by another server
     * resumes its delivery stream, and its parent sends only the cleared types again.
     * Every download keeps its desired query; one that lost rows reinstalls. Queued actions stay
     * queued: their predictions are replayed against the new definition, a prediction that no
     * longer applies is dropped (the action is still sent), and failures follow the outbox's
     * `failureStrategy`. A cleared type's indexes are dropped and ensured again for the new
     * definition, so a changed primary key also opens.
     *
     * `{migrate: module}` requires the target and stored definitions to match the module's history.
     * At open, switch the read contract, translate pending inputs and compatible pins,
     * replay predictions and invalidate old coverage together. Unambiguous field
     * renames and scalar additions can rewrite cached rows in the background.
     * Other conversions finish before opening. Incompatible inputs remain blocked
     * for inspection. An unknown source revision fails without altering the cache.
     */
    readonly onDefinitionChange?: import("./upgrade.js").DefinitionChange;
    readonly context?: Record<string, unknown>;
    /** Trusted upstream claim revision, including claims omitted by projection. */
    readonly accessRevision?: string;
    readonly mutators?: ActionMutatorRegistry;
    /** False acquires one-shot demand without background workers or new application outbox submissions. */
    readonly live?: boolean;
    readonly demand?: DemandPolicy;
    /** Can further constrain the physical reads of this replica's backend. */
    readonly readLimits?: Partial<ReadLimits>;
    readonly outbox?: {
        /** Maximum simultaneous upstream actions within the shared request budget.
         * Defaults to 1. Only disjoint,
         * retry-safe actions certified by the backend can share a dispatch.
         * An admitted sibling may commit even when another fails. */
        readonly maxConcurrentActions?: number;
        readonly retryPolicy?: { readonly maxRetries?: number; readonly retryDelayMs?: number };
        /** How long one attempt to send an action may take, attachment uploads included, in
         * milliseconds. Defaults to 30 seconds; Infinity disables it. An action's own
         * `timeoutMs` overrides it. */
        readonly timeoutMs?: number;
        readonly failureStrategy?: "pause" | "discard-all";
        /** Completed results only. Pending intent never expires. Default seven days. */
        readonly resultRetentionMs?: number;
        /** Where optimistic actions are predicted. `local` (default) runs the action here
         * on enqueue and on every rebase. `source` is only valid with a protocol source:
         * this replica neither resolves nor predicts its actions; it stores and forwards
         * them with their requested visibility, and the source resolves parameter defaults,
         * predicts against its own data, and replicates the result back. Use it for
         * embedded children that hold only the rows they display. */
        readonly prediction?: "local" | "source";
    };
    /** Only used when this replica serves speculative children. */
    readonly clientSessions?: ClientPolicy;
    readonly cache?: {
        /** Lazy by default. Pass selected module indexes to prepare and retain
         * locally. Ordered indexes use their first key plus a residual sort. */
        readonly indexes?: {
            readonly pinned?: readonly import("@party-stack/ontology-spec").ModuleIndex[];
            readonly maxIdleMs?: number;
        };
        readonly objects?: ObjectCachePolicy | false;
        readonly attachments?:
            | {
                  readonly minUnusedAgeMs?: number;
                  readonly sweepIntervalMs?: number;
                  readonly maxBytes?: number;
                  readonly targetBytes?: number;
              }
            | false;
    };
}
export type ReplicaOutboxPolicy = NonNullable<ReplicaConfiguration["outbox"]>;
export type ReplicaOptions = ReplicaConfiguration & {
    readonly namespace: string;
    readonly tables: TablesService;
    readonly attachments?: Pick<BackendAttachments, "read"> & Partial<Omit<BackendAttachments, "read">>;
    readonly blobs?: BlobStorageService;
    readonly encrypted?: OntologyBackendService["encrypted"];
    readonly encryptionKeyring?: EncryptionKeyringService;
    readonly network?: NetworkConnectivity;
    readonly capacity?: ResourceCapacity;
    /** @internal Children's delivery state, kept across reopens by a replica that follows its definition. */
    readonly deliveries?: import("./engine.js").ReplicaDeliveries;
    /** The connection this replica syncs through. Pass Connect's ConnectionLifecycle
     * (ConnectionAccess.authentication) so a watch the source rejects can renew its
     * credential; a plain monitor only waits for the connection to change. */
    readonly authentication?: ConnectionMonitor | ConnectionLifecycle;
    readonly backend: OntologyBackendService;
};
export interface ReplicaReads {
    readonly get: (
        objectType: string,
        key: Key
    ) => Effect.Effect<Record<string, unknown> | undefined, BackendError>;
    /** Read installed rows only; use demand.acquire to acquire upstream interest. */
    readonly readSubset: (
        subset: ObjectSubset
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[], BackendError>;
}
export interface ReplicaActionStatus {
    readonly pending?: PendingAction;
    /** Details of an earlier blocked action visible to this replica. */
    readonly blockedBy?: BackendError["blockedBy"];
    readonly receipt?: ActionReceipt;
    readonly error?: BackendError;
    readonly parentAcceptance?: { readonly sourceId: string };
}
export interface ReplicaOutbox {
    /** Local PendingAction rows include the private entry. This receiver
     * carries the same authority as entries, never the public system binding. */
    readonly ir: OntologyIR;
    readonly liveQuery: (
        document: import("@party-stack/ontology-spec").QueryDocument,
        options?: Pick<LiveQueryOptions, "inputs">
    ) => Stream.Stream<import("@party-stack/ontology-backend/query").LiveQueryBatch, BackendError>;
    readonly enqueue: (
        request: ActionRequest,
        options?: { readonly optimistic?: boolean }
    ) => Effect.Effect<PendingAction, BackendError>;
    readonly entries: Effect.Effect<
        readonly (PendingAction & { readonly forwarding: boolean })[],
        BackendError
    >;
    readonly get: (id: string) => Effect.Effect<ReplicaActionStatus, BackendError>;
    /** An earlier blocked action rejects the confirmation wait with Conflict. The action stays queued. */
    readonly wait: (
        id: string,
        options?: { readonly until?: "accepted" | "confirmed" }
    ) => Effect.Effect<ActionReceipt | undefined, BackendError>;
    readonly edit: (id: string, request: ActionRequest) => Effect.Effect<void, BackendError>;
    /** Resends a blocked action, even one whose last send may have committed. */
    readonly retry: (id: string) => Effect.Effect<void, BackendError>;
    /** Drops an action that is not being sent or awaiting confirmation, even one whose last
     * send may have committed. Removal does not undo a change the backend already made. */
    readonly remove: (id: string) => Effect.Effect<void, BackendError>;
}
export interface ReplicaService extends ReplicaReads {
    /** The definition the replica is open under now. */
    readonly ir: OntologyIR;
    readonly definition: ReplicaDefinitionState;
    readonly context: Record<string, unknown>;
    readonly sourceId: string;
    readonly upstreamKind: "committed" | "speculative";
    readonly network: NetworkConnectivity;
    readonly authentication?: ConnectionMonitor;
    /** Online only. Seal an action parameter before creating its outbox entry. */
    readonly encrypt: NonNullable<BackendEncryptedValues["encrypt"]>;
    readonly decrypt: (
        value: Encrypted,
        options?: { readonly cache?: boolean }
    ) => Effect.Effect<{ readonly value: unknown; readonly ciphertext?: string }, BackendError>;
    readonly attachments: ReplicaAttachments;
    readonly executeFunction: OntologyBackendService["executeFunction"];
    readonly streamFunction: NonNullable<OntologyBackendService["streamFunction"]>;
    /** One result. Defaults to a direct source query. Use replica to pull missing rows
     * into the cache, or local to inspect only resident rows. */
    readonly query: (
        document: import("@party-stack/ontology-spec").QueryDocument,
        settings?: LiveQueryOptions
    ) => Effect.Effect<Record<string, unknown>, BackendError>;
    /** A reset followed by keyed atomic changes. Use materializeQuery for whole snapshots. */
    readonly liveQuery: (
        document: import("@party-stack/ontology-spec").QueryDocument,
        settings?: LiveQueryOptions
    ) => Stream.Stream<import("@party-stack/ontology-backend/query").LiveQueryBatch, BackendError>;
    readonly actions: {
        readonly resolveParameters: (
            name: string,
            parameters: Record<string, unknown>
        ) => Effect.Effect<Record<string, unknown>, BackendError>;
        readonly validate: (
            name: string,
            parameters: Record<string, unknown>,
            options?: { readonly knownParameters?: readonly string[] }
        ) => Effect.Effect<ValidationReport, BackendError>;
        /** Queue local intent and await authoritative confirmation and local reconciliation. */
        readonly apply: (
            request: ActionRequest,
            options?: { readonly optimistic?: boolean }
        ) => Effect.Effect<ActionReceipt, BackendError>;
    };
    readonly confirmed: ReplicaReads;
    readonly demand: {
        /** Effective source and replica limits for readers that finish filtering or sorting locally. */
        readonly readLimits?: ReadLimits;
        readonly pins: ReplicaPins;
        /** Live demand defaults to cached availability while freshness repairs
         * continue. One-shot replicas and explicit complete reads await current coverage.
         * A consumer mirroring local rows has applied the demand once its stream
         * reaches the returned visible revision. This is local to this replica. */
        readonly acquire: (
            subset: ObjectSubset,
            options?: {
                readonly localOnly?: boolean;
                readonly resultType?: "cached" | "complete";
                readonly readLimits?: ReadLimits;
            }
        ) => Effect.Effect<{ readonly revision: number }, BackendError, Scope.Scope>;
    };
    readonly outbox: ReplicaOutbox;
    readonly status: {
        readonly get: Effect.Effect<ReplicaStatus, BackendError>;
        readonly changes: Stream.Stream<ReplicaStatus, BackendError>;
    };
    /** What the replica stores and has room for, measured now: cache bytes by object type, the
     * attachment cache, budgets and platform capacity. For a storage inspector or a settings
     * screen; it is not part of `status`, which changes often and stays cheap. */
    readonly usage: Effect.Effect<ReplicaUsage, BackendError>;
    /** Explicit bounded checkpoint, including existing pending actions in one-shot mode. */
    readonly syncOnce: Effect.Effect<void, BackendError>;
    /** syncOnce that first marks demanded data stale, so it is reloaded even when a
     * realtime watch reports it current. For user-initiated refresh (pull to refresh);
     * it costs a reload of every demanded subset. */
    readonly revalidate: Effect.Effect<void, BackendError>;
    readonly collectGarbage: (options?: ObjectCacheSweepOptions) => Effect.Effect<number, BackendError>;
}
/** Pin operations may be delegated to the device's persistent replica owner. */

export const makeReplica = Effect.fn("Replica.open")(function* (
    options: ReplicaOptions
): Effect.fn.Return<ReplicaService, BackendError, Scope.Scope> {
    if (
        options.cache?.attachments &&
        options.cache.attachments.sweepIntervalMs !== undefined &&
        (!Number.isFinite(options.cache.attachments.sweepIntervalMs) ||
            options.cache.attachments.sweepIntervalMs < 10)
    )
        return yield* new BackendError({
            operation: "replica.configure",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Attachment cache sweep interval must be at least 10 milliseconds.",
        });
    for (const policy of [options.cache?.objects, options.cache?.attachments]) {
        if (!policy) continue;
        if (
            (policy.maxBytes !== undefined && (!Number.isFinite(policy.maxBytes) || policy.maxBytes < 0)) ||
            (policy.targetBytes !== undefined &&
                (!Number.isFinite(policy.targetBytes) ||
                    policy.targetBytes < 0 ||
                    policy.maxBytes === undefined ||
                    policy.targetBytes > policy.maxBytes))
        )
            return yield* new BackendError({
                operation: "replica.configure",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Cache targets must be nonnegative and no larger than a finite maximum.",
            });
    }
    const resultAge = options.outbox?.resultRetentionMs;
    if (resultAge !== undefined && (Number.isNaN(resultAge) || resultAge < 0))
        return yield* new BackendError({
            operation: "replica.configure",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Completed action retention must be nonnegative or Infinity.",
        });
    const poll = options.demand?.refresh?.pollIntervalMs;
    if (poll !== undefined && poll !== false && (!Number.isFinite(poll) || poll < 100))
        return yield* new BackendError({
            operation: "replica.configure",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Demand polling must be false or at least 100 milliseconds.",
        });
    const source = options.backend;
    // Budget candidate rows where they are consumed. An RPC source exposes no
    // upstream policy. On-device stores and workers need no network allowance.
    const requested = resolveReadLimits(
        options.readLimits,
        source.readLimits ??
            (source.networks?.length === 0
                ? { maxOverfetchFactor: Infinity, maxUnboundedRows: Infinity }
                : undefined)
    );
    if (requested instanceof BackendError) return yield* requested;
    const limits = intersectReadLimits(source.readLimits, requested);
    const transport: OntologyBackendService =
        requested.maxOverfetchFactor === Infinity && requested.maxUnboundedRows === Infinity
            ? source
            : {
                  ...source,
                  readLimits: limits,
                  execute: (document, settings) =>
                      source.execute(document, {
                          ...settings,
                          readLimits: intersectReadLimits(limits, settings?.readLimits),
                      }),
              };
    const requests = requestsFor(source);
    const backend = guardBackend(transport, requests);
    const { speculative } = backend;
    const remoteAttachments = options.attachments ?? backend.attachments;
    const manager = options.blobs
        ? yield* makeBlobManagerFromStorage({
              storage: options.blobs,
              gcTime:
                  options.cache?.attachments === false
                      ? Infinity
                      : (options.cache?.attachments?.minUnusedAgeMs ?? 5 * 60_000),
              budget: options.cache?.attachments === false ? undefined : options.cache?.attachments,
              sweepIntervalMs:
                  options.cache?.attachments === false
                      ? undefined
                      : options.cache?.attachments?.sweepIntervalMs,
              remote: {
                  read: (id, settings) =>
                      remoteAttachments
                          ? remoteAttachments.read(
                                {
                                    ...(settings?.meta?.attachment as attachment | undefined),
                                    id,
                                },
                                settings?.range
                            )
                          : Effect.fail(
                                new BackendError({
                                    operation: "attachment.read",
                                    kind: "NotImplemented",
                                    retryable: false,
                                    message: "Attachment reads are unavailable.",
                                })
                            ),
                  metadata: remoteAttachments?.metadata
                      ? (id, settings) =>
                            remoteAttachments.metadata!(
                                {
                                    ...(settings?.meta?.attachment as attachment | undefined),
                                    id,
                                },
                                { select: settings?.select }
                            )
                      : undefined,
              },
          })
        : undefined;
    const blobs = options.blobs;
    const metadata = (
        localOnly: boolean
    ): import("@party-stack/ontology-backend/query").QueryReader["metadata"] =>
        manager
            ? (file, settings) =>
                  manager
                      .metadata(file.id, {
                          select: settings?.select,
                          readThrough: localOnly ? "cache" : "metadata",
                          meta: { attachment: file },
                      })
                      .pipe(
                          Effect.map((info) => ({
                              type: info.type,
                              size: info.size,
                              name: info.name ?? undefined,
                              dimensions: info.dimensions ?? undefined,
                          }))
                      )
            : localOnly
              ? undefined
              : remoteAttachments?.metadata;
    const contentCache =
        blobs &&
        (yield* Effect.gen(function* () {
            class Demand extends Data.Class<{ id: string; offset: number; length?: number }> {}
            const holds = yield* RcMap.make({
                lookup: ({ id, offset, length }: Demand) =>
                    blobs
                        .hold(id, { offset, length })
                        .pipe(
                            Effect.mapError((cause) => classifyBackendFailure("query.ensureContent", cause))
                        ),
                idleTimeToLive:
                    options.demand?.idleRetentionMs ??
                    (options.live === false ? 0 : DEFAULT_IDLE_RETENTION_MS),
            });
            return {
                blobs,
                metadata,
                hold: ({ attachment, range }: ContentRequest) =>
                    RcMap.get(
                        holds,
                        new Demand({ id: attachment.id, offset: range?.offset ?? 0, length: range?.length })
                    ),
            };
        }));
    const attachments = yield* makeReplicaAttachments({
        ir: options.ir,
        manager,
        stage: remoteAttachments?.stage,
    });
    const actionInputs = yield* makeActionAttachmentInputs({ ir: options.ir, manager });
    const prepare = (request: ActionRequest) =>
        prepareActionParameters({
            ir: options.ir,
            actionTypeName: request.name,
            parameters: request.parameters,
            blobManager: manager,
        });
    const handoffAttachments = Effect.fnUntraced(function* (
        uploads: Effect.Success<ReturnType<typeof prepare>>["attachmentUploads"]
    ) {
        for (const upload of uploads) {
            if (!remoteAttachments?.stage)
                return yield* new BackendError({
                    operation: "attachment.handoff",
                    kind: "NotImplemented",
                    retryable: false,
                    actionOutcome: "not-committed",
                    message: "The parent cannot receive staged attachment bytes.",
                });
            const staged = yield* remoteAttachments.stage(upload.attachment, upload.blob, {
                target: upload.target,
            });
            if (staged.id !== upload.attachment.id)
                return yield* new BackendError({
                    operation: "attachment.handoff",
                    kind: "Conflict",
                    retryable: false,
                    actionOutcome: "not-committed",
                    message: "A speculative parent must preserve staged attachment IDs.",
                });
        }
    });
    // Attachments this replica already handed to its parent, so forwarding retries don't resend
    // the bytes. Only staged uploads are tracked; their IDs never change.
    const handedOff = new Set<string>();
    const transfer =
        (submit: (request: ClientSubmission) => Effect.Effect<void, BackendError>) =>
        (request: ClientSubmission) =>
            Effect.gen(function* () {
                const prepared = yield* prepare(request.invocation);
                const submission = {
                    ...request,
                    stagedAttachments: prepared.attachmentUploads.map((upload) => upload.attachment.id),
                };
                // Send new bytes with the first submit rather than waiting for the parent to ask.
                const fresh = prepared.attachmentUploads.filter(
                    (upload) => !handedOff.has(upload.attachment.id)
                );
                if (fresh.length && remoteAttachments?.stage) {
                    yield* handoffAttachments(fresh);
                    for (const upload of fresh) handedOff.add(upload.attachment.id);
                }
                const result = yield* Effect.result(submit(submission));
                if (result._tag === "Success") return result.success;
                if (
                    result.failure.kind !== "NotFound" ||
                    result.failure.operation !== "replica.submit.attachments"
                )
                    return yield* result.failure;
                if (!remoteAttachments?.stage) return yield* result.failure;
                // The parent no longer has bytes it was sent (for example, it evicted them): send all again.
                yield* handoffAttachments(prepared.attachmentUploads);
                return yield* submit(submission);
            }).pipe(Effect.scoped);
    const engine = yield* makeReplicaKernel({
        ...options,
        customActions: new Set(Object.keys(options.mutators ?? {})),
        backend: {
            ...transport,
            requestBudget: requests,
            speculative: speculative && {
                ...speculative,
                submit: transfer(speculative.submit),
            },
            applyAction: (request: ActionRequest) =>
                Effect.gen(function* () {
                    const prepared = yield* prepare(request);
                    return yield* transport.applyAction({
                        ...request,
                        parameters: prepared.parameters,
                        attachmentUploads: prepared.attachmentUploads,
                    });
                }).pipe(Effect.scoped),
        },
        startSync: options.live !== false,
        indexCache: options.cache?.indexes,
        objectCacheGc: options.cache?.objects,
        storeBroaderSubsets:
            options.cache?.objects !== false && options.cache?.objects?.storeBroaderSubsets === true,
        connectivity: options.network,
        connection: options.authentication,
        clients: options.clientSessions,
        resultRetentionMs: options.outbox?.resultRetentionMs,
        outbox: {
            ...options.outbox?.retryPolicy,
            maxConcurrentActions: options.outbox?.maxConcurrentActions,
            failureStrategy: options.outbox?.failureStrategy,
            prediction: options.outbox?.prediction,
            timeoutMs: options.outbox?.timeoutMs,
            timeoutAllowanceMs: (invocation: ActionRequest) =>
                uploadAllowanceMs({
                    ir: options.ir,
                    actionTypeName: invocation.name,
                    parameters: invocation.parameters,
                    blobManager: manager,
                }),
        },
        execute: (tx, request, settings) =>
            executeAction({
                ir: options.ir,
                tx,
                request,
                context: options.context,
                mutators: options.mutators,
                prediction: true,
                resolveOnly: settings?.optimistic === false,
            }).pipe(Effect.map((execution) => execution.parameters)),
    });
    const encryptedValues = makeReplicaEncryptedValues({
        ir: options.ir,
        namespace: options.namespace,
        keyring: options.encryptionKeyring,
        cache: engine.encryptedCache,
        backend: {
            sourceId: backend.sourceId,
            encrypted: options.encrypted ?? backend.encrypted,
        },
    });
    // Release a download left by the removed single-pin API (stored as the "head" pin) once:
    // nothing reconciles it any more, so its rows and bytes would otherwise stay retained.
    const pinState = Table.make<unknown>({
        name: JSON.stringify(["replica", options.namespace, "query-pin"]),
    });
    if (
        (yield* options.tables
            .get(pinState, "head")
            .pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pins", cause)))) !== undefined
    )
        yield* Effect.scoped(
            Effect.flatMap(
                makeQueryPin({
                    ...options,
                    engine,
                    id: "head",
                    live: false,
                    attachments,
                }),
                (legacy) => legacy.clearPin()
            )
        );
    const pinOwner = yield* Effect.scope;
    const host = yield* Effect.serviceOption(Runtime);
    // Low-level replica fixtures can run directly on Tables. Their private
    // system ontology has no attachment fields or independent timers.
    const systemRuntime =
        host._tag === "Some" && host.value.tables === options.tables
            ? Effect.succeed(host.value)
            : Runtime.make({ tables: options.tables, blobBytes: new MemoryBlobBytesStore() }).pipe(
                  Effect.provideService(RuntimePartition, { owner: "replica", namespace: options.namespace })
              );
    let systemControlOpened = false;
    const systemControl = yield* Effect.cached(
        Scope.provide(
            Effect.flatMap(systemRuntime, (runtime) =>
                makeSystemControl({
                    controls: () => service.outbox,
                    hints: referenceKeyHints((document, settings) => queryData(backend, document, settings)),
                    ...options,
                    engine,
                    live: options.live !== false,
                    metadata: metadata(false),
                    attachments,
                    usage: Effect.suspend(() => usage),
                }).pipe(Effect.provideService(Runtime, runtime))
            ),
            pinOwner
        ).pipe(
            Effect.tap(() =>
                Effect.sync(() => {
                    systemControlOpened = true;
                })
            )
        )
    );
    // Start maintaining status and the redacted queue inventory when first serving the system ontology:
    // reconciling downloads alone does not need it, and each write wakes the reconciler.
    const statusWriter = yield* Effect.cached(
        Effect.flatMap(systemControl, (manager) =>
            Stream.runForEach(engine.statusChanges, () =>
                engine.status.pipe(
                    Effect.flatMap((current) =>
                        Effect.flatMap(engine.pendingActions, (pending) =>
                            manager.writeStatus(
                                replicaStatusRecord(current),
                                pending.map(pendingActionRecord)
                            )
                        )
                    ),
                    Effect.catchCause((cause) => Effect.logWarning("Could not save replica status", cause))
                )
            ).pipe(Effect.forkIn(pinOwner), Effect.asVoid)
        )
    );
    const pins: ReplicaPins = {
        backend: Effect.flatMap(systemControl, (pins) => Effect.andThen(statusWriter, pins.backend)),
        list: Effect.flatMap(systemControl, (pins) => pins.list),
        changes: Stream.unwrap(Effect.map(systemControl, (pins) => pins.changes)),
        set: (pin) => Effect.flatMap(systemControl, (pins) => pins.set(pin)),
        remove: (id) => Effect.flatMap(systemControl, (pins) => pins.remove(id)),
        update: (change) => Effect.flatMap(systemControl, (pins) => pins.update(change)),
        clear: (name) => Effect.flatMap(systemControl, (pins) => pins.clear(name)),
    };
    // Resume durable acquisition/cancellation even with no tab observing controls.
    if (
        (yield* options.tables
            .keys(Table.make({ name: JSON.stringify(["replica", options.namespace, "query-pin"]) }))
            .pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pins", cause)))).some(
            (key) => key !== "head"
        )
    )
        yield* systemControl;
    // What the replica stores and has room for. Measuring reads sizes from storage and asks the
    // platform, so it is its own request and no part of the status.
    const usage = Effect.gen(function* () {
        const memory = options.capacity && (yield* Effect.result(options.capacity.memory));
        const storage = options.capacity && (yield* Effect.result(options.capacity.storage));
        return {
            capacity: options.capacity && {
                memory: memory?._tag === "Success" ? memory.success : undefined,
                storage: storage?._tag === "Success" ? storage.success : undefined,
                memoryError: memory?._tag === "Failure" ? "Memory estimate unavailable." : undefined,
                storageError: storage?._tag === "Failure" ? "Storage estimate unavailable." : undefined,
            },
            cache: {
                objects: yield* engine.cacheUsage,
                attachments: options.blobs && {
                    bytes: yield* options.blobs.usage.pipe(
                        Effect.mapError((cause) => classifyBackendFailure("replica.cache", cause))
                    ),
                    maxBytes:
                        options.cache?.attachments === false
                            ? undefined
                            : options.cache?.attachments?.maxBytes,
                    targetBytes:
                        options.cache?.attachments === false
                            ? undefined
                            : (options.cache?.attachments?.targetBytes ??
                              (options.cache?.attachments?.maxBytes === undefined
                                  ? undefined
                                  : Math.floor(options.cache.attachments.maxBytes * 0.8))),
                },
            },
        };
    }).pipe(Effect.withSpan("Replica.usage"));
    const compile = (subset: ObjectSubset) => compileObjectSubset(options.ir, subset, options.context);
    const reads = (confirmed: boolean): ReplicaReads => ({
        get: (type, key) => (confirmed ? engine.confirmed : engine).get(type, key),
        readSubset: Effect.fn("Replica.readSubset")(function* (subset: ObjectSubset) {
            const scan = yield* compile(subset);
            return yield* (confirmed ? engine.confirmed : engine).loadSubset(scan.objectType, scan.query);
        }),
    });
    const control = (id: string) =>
        engine.pendingActions.pipe(
            Effect.map((entries) =>
                entries.some((entry) => entry.invocation.id === id && entry.forwarding)
                    ? engine
                    : (speculative?.outbox ?? engine)
            )
        );
    const resolveLocally = Effect.fn("Replica.resolveParameters")(function* (
        name: string,
        parameters: Record<string, unknown>
    ) {
        return yield* Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope;
                // Rows that current coverage already proves are read as they are. Only rows the
                // replica does not hold, or holds stale, take a demand and a sync, kept until
                // the resolution ends. `resolveReadActionParameters` asks for each object and
                // subset once, so a form of many defaults over one object makes one read.
                const loadSubset = Effect.fnUntraced(function* (type: string, query?: Query) {
                    const subset = { objectType: type, query };
                    const covered = yield* engine.readCovered(subset);
                    if (covered) return covered;
                    return yield* Scope.provide(
                        Effect.gen(function* () {
                            yield* engine.demand(subset);
                            yield* engine.syncSubset(subset);
                            return yield* engine.confirmed.loadSubset(type, query);
                        }),
                        scope
                    );
                });
                return yield* resolveReadActionParameters({
                    ir: options.ir,
                    name,
                    parameters,
                    context: options.context,
                    read: {
                        loadSubset,
                        get: (type, key) => {
                            const object = options.ir.objectTypes.find((object) => object.name === type);
                            return object
                                ? Effect.map(
                                      loadSubset(type, {
                                          where: eq(field(object.primaryKey), key),
                                          limit: 1,
                                      }),
                                      (rows) => rows[0]?.value
                                  )
                                : engine.confirmed.get(type, key);
                        },
                    },
                });
            })
        );
    });
    const checkpoint = engine.syncOnce.pipe(
        Effect.andThen(
            Effect.suspend(() =>
                systemControlOpened
                    ? Effect.flatMap(systemControl, (manager) => manager.refresh)
                    : Effect.void
            )
        )
    );
    const service: ReplicaService & {
        readonly [kernel]: KernelService;
        readonly [upstream]?: OntologyBackendService;
        readonly [content]?: typeof contentCache;
    } = {
        [kernel]: engine,
        [upstream]: backend,
        [content]: contentCache,
        ...reads(false),
        ir: engine.ir,
        definition: {
            current: Effect.succeed(engine.ir),
            changes: Stream.concat(Stream.make(engine.ir), Stream.never),
        },
        context: options.context ?? {},
        sourceId: engine.sourceId,
        upstreamKind: speculative ? "speculative" : "committed",
        network: engine.connectivity,
        authentication: engine.connection,
        encrypt: encryptedValues.encrypt,
        decrypt: encryptedValues.decrypt,
        attachments,
        actions: {
            resolveParameters: (name, parameters) =>
                backend.resolveActionParameters &&
                (!backend.actionCapabilities ||
                    backend.actionCapabilities.some((a) => a.name === name && a.resolveParameters))
                    ? backend.resolveActionParameters(name, parameters)
                    : resolveLocally(name, parameters),
            validate: (name, parameters, settings) =>
                backend.validateAction &&
                (!backend.actionCapabilities ||
                    backend.actionCapabilities.some((a) => a.name === name && a.validate))
                    ? backend.validateAction(name, parameters, settings)
                    : Effect.succeed({ certain: false as const }),
            apply: Effect.fn("Replica.applyAction")(function* (request, settings) {
                yield* service.outbox.enqueue(request, { optimistic: settings?.optimistic });
                const receipt = yield* service.outbox.wait(request.id);
                if (!receipt)
                    return yield* new BackendError({
                        operation: "applyAction",
                        kind: "ResultExpired",
                        message: "Action result is unavailable.",
                        retryable: false,
                        actionOutcome: "unknown",
                    });
                return receipt;
            }),
        },
        query: (document, settings) => queryOnce(service, backend, document, settings, contentCache),
        liveQuery: (document, settings) => liveQuery(service, backend, document, settings, contentCache),
        // Staged byte sources stay open while the call reads them.
        executeFunction: (name, parameters, attachmentUploads) =>
            Effect.scoped(
                Effect.flatMap(
                    prepareFunctionParameters({
                        ir: options.ir,
                        functionName: name,
                        parameters,
                        blobManager: manager,
                        attachmentUploads,
                    }),
                    ({ parameters: normalized, attachmentUploads: uploads }) =>
                        uploads.length
                            ? backend.executeFunction(name, normalized, uploads)
                            : backend.executeFunction(name, normalized)
                )
            ),
        // A stream belongs to both its consumer and this replica. Closing
        // either releases the remote call even between pulls.
        streamFunction: (name, parameters) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    if (!backend.streamFunction)
                        return yield* new BackendError({
                            operation: "streamFunction",
                            kind: "NotImplemented",
                            message: "The backend cannot stream functions.",
                            retryable: false,
                        });
                    if (pinOwner.state._tag === "Closed") return yield* Effect.interrupt;
                    const lease = yield* Effect.acquireRelease(Scope.fork(pinOwner), (scope, exit) =>
                        Scope.close(scope, exit)
                    );
                    const { parameters: normalized, attachmentUploads } = yield* prepareFunctionParameters({
                        ir: options.ir,
                        functionName: name,
                        parameters,
                        blobManager: manager,
                    });
                    if (attachmentUploads.length)
                        return yield* new BackendError({
                            operation: "streamFunction",
                            kind: "NotImplemented",
                            message: "Stream arguments must use uploaded attachment handles.",
                            retryable: false,
                        });
                    const pull = yield* Scope.provide(
                        Stream.toPull(backend.streamFunction(name, normalized)),
                        lease
                    );
                    return Stream.fromPull(
                        Effect.succeed(
                            // Scope.provide releases acquired resources. Also stop a pull
                            // already suspended inside the producer when the replica closes.
                            Effect.suspend(() =>
                                lease.state._tag === "Closed"
                                    ? Effect.interrupt
                                    : Effect.flatMap(Effect.forkIn(pull, lease), Fiber.join)
                            )
                        )
                    );
                })
            ),
        confirmed: reads(true),
        demand: {
            readLimits: limits,
            pins,
            acquire: Effect.fn("Replica.demand")(function* (
                subset: ObjectSubset,
                settings?: {
                    readonly localOnly?: boolean;
                    readonly resultType?: "cached" | "complete";
                    readonly readLimits?: ReadLimits;
                }
            ) {
                const scan = yield* compile(subset);
                if (settings?.localOnly) {
                    yield* engine.retainLocal(scan.objectType, scan.query);
                    return { revision: yield* engine.readVisibleRevision };
                }
                const bounds = settings?.readLimits && resolveReadLimits(settings.readLimits);
                if (bounds instanceof BackendError) return yield* bounds;
                yield* engine.demand(scan, bounds);
                yield* engine.syncSubset(scan, {
                    resultType: settings?.resultType ?? engine.defaultResultType,
                });
                return { revision: yield* engine.readVisibleRevision };
            }),
        },
        outbox: {
            enqueue:
                options.live === false
                    ? () =>
                          Effect.fail(
                              new BackendError({
                                  operation: "outbox.enqueue",
                                  kind: "InvalidConfiguration",
                                  retryable: false,
                                  message:
                                      "One-shot replicas do not accept new outbox actions. Apply actions directly through the upstream backend.",
                              })
                          )
                    : (request, settings) =>
                          actionInputs(request, (normalized) => engine.enqueue(normalized, settings)),
            ir: outboxOntology,
            liveQuery: (document, settings) => outboxQuery(engine, document, settings?.inputs),
            entries: engine.pendingActions,
            get: engine.actionStatus,
            wait: engine.awaitAction,
            edit: (id, request) =>
                actionInputs(request, (normalized) =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const target = yield* control(id);
                            if (target !== engine)
                                yield* handoffAttachments((yield* prepare(normalized)).attachmentUploads);
                            yield* target.edit(id, normalized);
                        })
                    )
                ),
            retry: (id) => control(id).pipe(Effect.flatMap((target) => target.retry(id))),
            remove: (id) =>
                control(id).pipe(
                    Effect.flatMap((target) =>
                        target
                            .remove(id)
                            .pipe(
                                Effect.andThen(
                                    target === engine ? Effect.void : engine.acknowledgeParentRemoval(id)
                                )
                            )
                    )
                ),
        },
        status: { get: engine.status, changes: engine.statuses },
        usage,
        syncOnce: checkpoint,
        revalidate: Effect.andThen(engine.markDemandedStale, checkpoint),
        collectGarbage: engine.collectGarbage,
    } satisfies ReplicaService & {
        readonly [kernel]: KernelService;
        readonly [upstream]?: OntologyBackendService;
        readonly [content]?: typeof contentCache;
    };
    return service;
});
