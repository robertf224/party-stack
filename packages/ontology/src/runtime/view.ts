import { BackendError } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplicaMonitor } from "@party-stack/ontology-replica";
import { Runtime } from "@party-stack/runtime";
import { Effect, Scope, Fiber, Stream } from "effect";
import { createOntologyReplicaAction } from "../live/actions/createOntologyReplicaAction.js";
import { makeOperations, actionResult } from "../live/effects.js";
import { makeLiveQuery, makeQueryHandle } from "../live/liveQuery.js";
import { makeOntologyPins } from "../live/pins.js";
import type { OntologyReplicaAttachments } from "../live/attachments/createOntologyReplicaAttachments.js";
import type {
    OntologyReplica,
    OntologyReplicaCallOptions,
    OntologyReplicaQueryOptions,
    OntologyReplicaWrites,
} from "../live/OntologyReplica.js";
import type { OntologyOutbox, OntologyOutboxEntry, OntologyActionRequest } from "../live/outbox/types.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { PendingAction, ReplicaService } from "@party-stack/ontology-replica";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";
import type { TraceStore } from "@party-stack/runtime/tracing";
const aborted = (signal: AbortSignal) =>
    Effect.callback<never>((resume) => {
        const abort = () => resume(Effect.interrupt);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        return Effect.sync(() => signal.removeEventListener("abort", abort));
    });
const toEntry = (entry: PendingAction, forwarding = false): OntologyOutboxEntry => ({
    id: entry.invocation.id,
    sequence: entry.sequence,
    request: {
        actionTypeName: entry.invocation.name,
        parameters: entry.invocation.parameters,
        idempotencyKey: entry.invocation.id,
        replay: entry.invocation.replay,
        timeoutMs: entry.invocation.timeoutMs,
    },
    visibility: entry.optimistic ? "optimistic" : "confirmed",
    status: entry.state,
    createdAt: entry.createdAt,
    attempts: entry.attempts,
    attemptStage: forwarding ? "forwarding" : "execution",
    retryable: entry.failureRetryable ?? true,
    nextAttemptAt: entry.nextAttemptAt ?? 0,
    lastError: entry.failure
        ? new BackendError({
              operation: "applyAction",
              kind: entry.failure,
              message:
                  entry.failureMessage ?? "Action is blocked; resolve its cause and retry or discard it.",
              retryable: entry.failureRetryable ?? false,
              actionOutcome: entry.failureOutcome,
              issues: entry.failureIssues,
          })
        : undefined,
    prediction: entry.prediction ?? (entry.optimistic ? "applied" : "none"),
    predictionError:
        entry.prediction === "dropped" && entry.predictionFailure
            ? new BackendError({
                  operation: "replayAction",
                  kind: entry.predictionFailure,
                  message: entry.predictionMessage ?? "The local prediction failed.",
                  retryable: false,
              })
            : undefined,
});
export interface ReplicaViewOptions {
    readonly ir: OntologyIR;
    readonly context: Record<string, unknown>;
    readonly writes?: OntologyReplicaWrites;
    readonly replica: ReplicaService;
    readonly attachments: OntologyReplicaAttachments;
    readonly open?: OntologyReplica["effect"]["open"];
    readonly systemBackend?: Effect.Effect<
        import("@party-stack/ontology-backend").OntologyBackendService,
        BackendError,
        Scope.Scope
    >;
    readonly traces?: TraceStore;
    readonly parentDiagnostics?: OntologyReplica["diagnostics"];
    readonly diagnosticLabel?: string;
}

/** Materialize a scoped UI view over an existing replica; engine ownership is independent. */
export const makeReplicaOntologyView = Effect.fn("Ontology.view")(function* (
    options: ReplicaViewOptions
): Effect.fn.Return<Omit<OntologyReplica, "cleanup" | "definition">, BackendError, Runtime | Scope.Scope> {
    const { ir, context, replica } = options;
    const visiblePending = replica.outbox.entries;
    const plans = new WeakMap<object, import("../live/OntologyReplica.js").LiveQueryPlan>();
    const replicaMonitor = yield* makeReplicaMonitor(replica.status.changes);
    const owner = yield* Effect.scope;
    const captured = yield* Effect.context<Runtime>();
    const run = <A, E>(work: Effect.Effect<A, E, Scope.Scope>, signal?: AbortSignal) =>
        Effect.runPromiseWith(captured)(
            Effect.suspend(() =>
                owner.state._tag === "Closed"
                    ? Effect.interrupt
                    : Effect.flatMap(
                          Effect.forkIn(Scope.provide(work, owner), owner, { startImmediately: true }),
                          (fiber) => Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(fiber)))
                      )
            ),
            { signal }
        );
    const wait = (id: string, until: "accepted" | "confirmed" = "confirmed") =>
        replica.outbox
            .wait(id, { until })
            .pipe(Effect.map((receipt) => (receipt ? actionResult(receipt) : undefined)));
    const enqueue = async (
        request: Omit<OntologyActionRequest, "idempotencyKey"> & { idempotencyKey?: string },
        visibility?: "confirmed" | "optimistic"
    ) => {
        const invocation: ActionRequest = {
            id: request.idempotencyKey ?? crypto.randomUUID(),
            name: request.actionTypeName,
            parameters: request.parameters,
            replay: request.replay,
            timeoutMs: request.timeoutMs,
        };
        const entry = await run(
            replica.outbox.enqueue(invocation, {
                optimistic: (visibility ?? options.writes?.defaultVisibility) === "optimistic",
            })
        );
        const accepted = run(wait(entry.invocation.id, "accepted")).then(() => undefined);
        void accepted.catch(() => undefined);
        const completed = run(wait(entry.invocation.id)).then((result) => {
            if (!result)
                throw new BackendError({
                    operation: "applyAction",
                    kind: "ResultExpired",
                    message: "Action result is unavailable.",
                    retryable: false,
                    actionOutcome: "unknown",
                });
            return result;
        });
        void completed.catch(() => undefined);
        if (replica.upstreamKind === "speculative") await accepted;
        return { entry: toEntry(entry, replica.upstreamKind === "speculative"), accepted, completed };
    };
    const outbox: OntologyOutbox = {
        entries: makeQueryHandle(
            owner,
            captured,
            () => replica.outbox.liveQuery(objectDocument(objectSubset("PendingAction"), ["entry"])),
            ({ rows }) =>
                (rows as { entry: PendingAction & { forwarding: boolean } }[]).map(({ entry }) =>
                    toEntry(entry, entry.forwarding)
                )
        ),
        enqueue: async <A>(
            request: Omit<OntologyActionRequest, "idempotencyKey"> & { idempotencyKey?: string },
            settings?: { visibility?: "confirmed" | "optimistic" }
        ) => {
            const result = await enqueue(request, settings?.visibility);
            return { ...result, completed: result.completed as Promise<A> };
        },
        remove: (id) => run(replica.outbox.remove(id)),
        retry: (id) => run(replica.outbox.retry(id)),
        wait: <A>(id: string, settings?: { until?: "accepted" | "confirmed"; signal?: AbortSignal }) =>
            run(wait(id, settings?.until), settings?.signal) as Promise<A | void>,
        edit: async (id, update) => {
            const entry = (await run(visiblePending)).find((entry) => entry.invocation.id === id);
            if (!entry)
                throw new BackendError({
                    operation: "outbox.edit",
                    kind: "NotFound",
                    retryable: false,
                    message: "Outbox entry is unavailable.",
                });
            const request = toEntry(entry).request;
            update(request);
            const invocation = {
                id,
                name: request.actionTypeName,
                parameters: request.parameters,
                replay: request.replay,
                timeoutMs: request.timeoutMs,
            };
            await run(replica.outbox.edit(id, invocation));
        },
    };
    const liveQuery = makeLiveQuery(Effect.succeed(replica), owner, captured, () => replica.ir, plans);
    const effect = makeOperations(ir, replica, owner, liveQuery, options.writes, options.open);
    const execute = Effect.runPromiseWith(captured);
    const actions = Object.fromEntries(
        Object.entries(effect.actions).map(([name, action]) => [
            name,
            createOntologyReplicaAction(action, execute),
        ])
    );
    const system = yield* makeOntologyPins({
        backend: options.systemBackend ?? replica.demand.pins.backend,
    });
    return {
        ir,
        context,
        actions,
        outbox,
        pins: system.pins,
        system: system.system,
        liveQuery,
        effect,
        open: (ref, contract) => run(effect.open(ref, contract)).then((child) => child.view),
        attachments: options.attachments,
        encrypt: (actionType, parameter, value, options) =>
            execute(effect.encrypt(actionType, parameter, value), options),
        decrypt: (value, settings) => execute(effect.decrypt(value, settings), { signal: settings?.signal }),
        query: ((
            query: QueryDocument | AnyTypedQuery | Record<string, AnyTypedQuery>,
            settings?: OntologyReplicaQueryOptions
        ) => {
            const { signal, ...options } = settings ?? {};
            return execute(effect.query(query as QueryDocument, options), { signal });
        }) as OntologyReplica["query"],
        functions: Object.fromEntries(
            Object.entries(effect.functions).map(([name, call]) => [
                name,
                (parameters: Record<string, unknown>, settings?: OntologyReplicaCallOptions) => {
                    const result: unknown = call(parameters);
                    if (!Stream.isStream(result))
                        return execute(result as Effect.Effect<unknown, BackendError>, {
                            signal: settings?.signal,
                        });
                    const source = result as Stream.Stream<unknown, BackendError>;
                    const signal = settings?.signal;
                    return Stream.toAsyncIterableWith(
                        signal
                            ? Stream.suspend(() =>
                                  signal.aborted
                                      ? Stream.fromEffect(Effect.interrupt)
                                      : source.pipe(Stream.interruptWhen(aborted(signal)))
                              )
                            : source,
                        captured
                    );
                },
            ])
        ) as OntologyReplica["functions"],
        traces: options.traces,
        diagnostics: {
            label: options.diagnosticLabel,
            role: replica.upstreamKind === "committed" ? "host" : "replica",
            location: "In process",
            replica: replicaMonitor,
            queryPlan: (snapshot) => plans.get(snapshot),
            traces: options.traces,
            parent: options.parentDiagnostics,
        },
        replica,
    };
});
