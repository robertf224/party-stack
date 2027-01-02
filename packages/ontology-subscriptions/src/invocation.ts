import { queryData } from "@party-stack/ontology-backend";
import { BackendError, supportsActionRetry, isUnknownActionOutcome } from "@party-stack/ontology-backend";
import { maintainFromStorage, sharedReadScope, type Projection } from "@party-stack/ontology-backend/owned";
import {
    durableSelection,
    queryInterests,
    planScheduledRead as planRead,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import {
    domainIssue,
    type prepareInvocation,
    type OntologyIR,
    type PrivateActions,
    type ModuleRelease,
} from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { actionWaves, actionDependenciesByName } from "@party-stack/ontology-storage/module";
import { Scheduler, type RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Schema, Stream } from "effect";
import {
    afterFailure,
    dispatchAction,
    dispatchMarker,
    retryTime,
    type SubscriptionSource,
} from "./delivery.js";
import { invalid } from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import type { DeliveryStore, Claim, Run, DeliveryState } from "./deliveryStore.js";
import type { QuerySnapshot } from "./types.js";
import type { UserId } from "@party-stack/ontology-spec/utils";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

type Values = Record<string, unknown>;
const isBatch = Schema.is(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)));
type Prepared = ReturnType<typeof prepareInvocation>;
type Waiting = Extract<Prepared, { kind: "waitFor"; name: string }>;
type Selection = Extract<Prepared, { kind: "snapshot" }>;
type DispatchRequest = Extract<Prepared, { kind: "applyAction" | "applyActions" | "call" | "stream" }>;
type PlanRow = Record<string, unknown>;
export type DeliveryOptions = SubscriptionSource & {
    readonly ir: OntologyIR;
};
export type DeliverySource = Pick<SubscriptionSource, "backend" | "maintain"> & {
    /** Only an authorized, owned view can prove reads independent of the creator. */
    readonly principal?: Effect.Effect<{ readonly projection: Projection }, BackendError>;
};
export interface HostedDeliveries {
    /** Host-selected capabilities relevant to a pending function call. */
    readonly environments?: Readonly<Record<string, string>>;
    readonly functions: ModuleRelease["manifest"]["implementation"]["functions"];
    readonly ir: OntologyIR;
    readonly identity: string;
    readonly owner: NonNullable<SubscriptionSource["owner"]>;
    readonly forUser: (user: UserId) => DeliverySource;
    /** Check whether the originating handle is still installed while
     * holding the destination writer, after resolving current permissions. */
    readonly guard?: (id: string) => Effect.Effect<void, BackendError>;
    /** Reenter a verified local action through the submitting user's view. */
    readonly prepareAtomic?: (
        run: Run,
        module: PrivateActions,
        source: DeliverySource
    ) => Effect.Effect<Effect.Effect<void, BackendError>, BackendError>;
}
function validatedRows(request: Selection, rows: readonly PlanRow[]) {
    if (request.one && rows.length > 1) throw new TypeError("Expected a single snapshot row.");
    const keys = new Set<string>();
    const items = rows.map((row) => {
        if (request.key !== undefined) {
            const raw = row[request.key];
            const key =
                request.keyType === "integer" ? (Number.isSafeInteger(raw) ? String(raw) : undefined) : raw;
            if (typeof key !== "string" || !key || keys.has(key))
                throw new TypeError("Expected unique keys in a delivery selection.");
            keys.add(key);
        }
        return Object.fromEntries(
            request.parameters.flatMap((name) => (Object.hasOwn(row, name) ? [[name, row[name]]] : []))
        );
    });
    return request.one ? items[0] : items;
}
const inputsFor = (request: Waiting | Selection, values: Values) =>
    request.query.inputs?.length
        ? Object.fromEntries(
              request.query.inputs.flatMap(({ name }) =>
                  Object.hasOwn(values, name) ? [[name, values[name]]] : []
              )
          )
        : undefined;

export interface Receipt {
    readonly values?: Values;
    readonly expired?: boolean;
    readonly commit?: Effect.Effect<void, BackendError>;
}
export type Reply = (
    run: Run,
    receipt?: Receipt
) => Effect.Effect<boolean, BackendError | RuntimeError | OntologyStorageError>;

/** An invoker can issue one request and return a receipt. It cannot
 * inspect other handlers, choose a destination or start another request. */
export function invoker(
    options: DeliveryOptions | HostedDeliveries,
    store: DeliveryStore,
    scope: string,
    contract: string,
    safeWindow: number
) {
    const hosted = "forUser" in options;
    const { ir, owner } = options;
    const sourceId = hosted ? options.owner.sourceId : options.backend.sourceId;
    const recheckMs = hosted ? undefined : options.recheckMs;
    const finish = (run: Run, status: "failed" | "uncertain", failure: DeliveryState["failure"]) =>
        store.update({ ...run, status, deadline: undefined, failure });
    const failed = Effect.fnUntraced(function* (
        run: Run,
        error: unknown,
        timeout?: number,
        priorUnknown = false,
        action?: string
    ) {
        if (!(error instanceof BackendError)) return yield* finish(run, "failed", "InvalidRequest");
        const now = yield* Clock.currentTimeMillis;
        const { dispatch } = run;
        const attempt = run.attempt + (dispatch ? 0 : 1);
        const deadline = Math.min(
            timeout ?? Number.MAX_SAFE_INTEGER,
            retryTime(now, attempt, error.retryAfterMs)
        );
        const outcome = afterFailure(error, deadline, dispatch, priorUnknown);
        if (outcome.status !== "retrying") {
            const code =
                outcome.status === "failed" && action && error.kind === "ValidationFailed"
                    ? error.issues?.find((issue) => domainIssue(ir, action, issue))?.code
                    : undefined;
            return yield* finish(code ? { ...run, errorCode: code } : run, outcome.status, error.kind);
        }
        return yield* store.update({
            ...run,
            status: "retrying",
            deadline,
            attempt,
            dispatch: outcome.dispatch,
            failure: error.kind,
        });
    });
    const expired = (reply: Reply, run: Run) => reply(run, { expired: true });
    const select = Effect.fnUntraced(function* (
        { backend, maintain, principal }: DeliverySource,
        run: Run,
        reply: Reply,
        request: Waiting | Selection,
        claimed: QueryWrites | null,
        until?: number
    ) {
        const inputs = inputsFor(request, run.values);
        if (owner && request.kind === "waitFor") {
            // A match shares one bit, never the observer's authority, data or
            // continuation. Recheck admission on the follower's own wake too.
            let scope: string | undefined;
            if (principal) {
                const admitted = yield* Effect.result(principal);
                if (admitted._tag === "Failure") return yield* failed(run, admitted.failure, until);
                scope = sharedReadScope(admitted.success.projection, request.query);
            }
            const privateKey = () => fingerprint([1, contract, run.user, request.query, inputs]);
            const key = scope ? fingerprint([2, contract, scope, request.query, inputs]) : privateKey();
            if (
                run.observation?.kind === "matched" &&
                (run.observation.key === key ||
                    (scope !== undefined && run.observation.key === privateKey())) &&
                (until === undefined || run.observation.at < until)
            )
                return yield* reply(run);
            if (until !== undefined && until <= (yield* Clock.currentTimeMillis))
                return yield* expired(reply, run);
            const dependencies = yield* queryInterests(ir, request.query, inputs, run.user);
            const observation = yield* store.listen(run, dependencies, key);
            if (!observation) return false;
            if (observation.kind === "matched")
                return yield* until !== undefined && until <= observation.at
                    ? expired(reply, run)
                    : reply(run);
            if (observation.kind !== "read")
                return yield* store.update({
                    ...run,
                    status: "waiting",
                    deadline: until,
                    attempt: 0,
                    failure: undefined,
                });
        } else if (until !== undefined && until <= (yield* Clock.currentTimeMillis))
            return yield* expired(reply, run);
        const project = (value: Values) => value[request.name] as PlanRow[];
        const source = planRead(
            (doc, options) => queryData(backend, doc, options),
            ir,
            request.query,
            project,
            inputs
        );
        const read = Effect.gen(function* (): Effect.fn.Return<
            QuerySnapshot<PlanRow>,
            BackendError | RuntimeError
        > {
            // A wait resumes on its first match. Its committed prior result is
            // always empty. A snapshot request reads the full result once.
            const local = owner && owner === backend && !owner.readLimits && !ir.context && !ir.policy;
            const plan = maintain ?? (local ? maintainFromStorage(owner.storage, { ir }) : undefined);
            if (owner && request.kind === "waitFor" && plan) {
                const delta = yield* plan(
                    request.query,
                    durableSelection(request.query, inputs, {
                        ...store.waitState(run.id),
                        contract: fingerprint([1, contract, run.revision, run.user, run.operation, inputs]),
                        project,
                    })
                )(store.writes(run, claimed));
                if (delta) return delta;
            }
            return yield* source.read;
        });
        const answer = yield* Effect.result(read);
        if (answer._tag === "Failure") return yield* failed(run, answer.failure, until);
        const { rows, next } = answer.success;
        if (!Array.isArray(rows)) return yield* finish(run, "failed", "InvalidResponse");
        const now = yield* Clock.currentTimeMillis;
        if (request.kind === "waitFor") {
            if (until !== undefined && until <= now) return yield* expired(reply, run);
            if (rows.length) return yield* reply(run);
            const wake = Math.min(
                next ?? Infinity,
                until ?? Infinity,
                recheckMs === undefined ? Infinity : now + recheckMs
            );
            return yield* store.update(
                {
                    ...run,
                    status: "waiting",
                    deadline: wake === Infinity ? undefined : wake,
                    attempt: 0,
                    failure: undefined,
                },
                { evidence: answer.success.commit }
            );
        }
        const items = yield* Effect.result(Effect.try(() => validatedRows(request, rows)));
        if (items._tag === "Failure") return yield* finish(run, "failed", "InvalidResponse");
        return yield* reply(run, {
            values: request.result ? { ...run.values, [request.result]: items.success } : run.values,
        });
    });
    // A batch is one frozen list of requests, never a program counter. Each
    // member has its own receipt and goes through the same current authority
    // and admission budget as a single request. On recovery, replay the exact
    // list against those receipts or stop when the shortest window expires.
    const dispatchBatch = Effect.fnUntraced(function* (
        backend: SubscriptionSource["backend"],
        run: Run,
        reply: Reply,
        request: Extract<DispatchRequest, { kind: "applyActions" }>,
        items: unknown,
        replay: boolean
    ) {
        const { action: name, concurrency } = request;
        if (!isBatch(items)) return yield* finish(run, "failed", "InvalidRequest");
        const marker = run.dispatch!;
        const capabilities = backend.actionCapabilities?.filter((c) => c.name === name);
        const resolve = marker.windowMs ? actionDependenciesByName(capabilities).get(name) : undefined;
        const budget = backend.requestBudget;
        const waves = actionWaves(items.length, (i) => resolve?.(items[i]!), concurrency);
        const check = store.check(run.id, run.lease);
        const guard = hosted && options.guard?.(run.id);
        const send = (i: number) => {
            const action = dispatchAction(
                backend,
                { id: fingerprint([marker.id, i]), name, parameters: items[i]! },
                // An earlier wave can outlive its receipt window. Fence even
                // the first attempt after queuing for the next available slot.
                marker.windowMs ? marker : undefined,
                owner,
                guard ? Effect.andThen(guard, check) : check
            );
            return Effect.result(budget ? budget.dispatch(action) : action);
        };
        let committed = false;
        for (const wave of waves) {
            // Wait for the whole group even on failure. A rejected sibling
            // cannot cancel or roll back another destination's commit.
            const responses = yield* Effect.forEach(wave, send, { concurrency });
            const errors: BackendError[] = [];
            for (const response of responses) {
                if (response._tag === "Success") committed = true;
                else errors.push(response.failure);
            }
            if (errors.length) {
                const failure = errors.find((error) => !error.retryable) ?? errors[0]!;
                const uncertain = errors.some(isUnknownActionOutcome);
                // A retry must preserve the window for committed siblings,
                // even when the failing member is known not to have committed.
                return yield* failed(
                    run,
                    failure,
                    undefined,
                    replay || uncertain || (committed && failure.retryable),
                    name
                );
            }
        }
        return yield* reply(run);
    });
    const dispatch = Effect.fnUntraced(function* (
        backend: SubscriptionSource["backend"],
        run: Run,
        reply: Reply,
        request: DispatchRequest
    ) {
        const args = yield* Effect.result(Effect.try(() => request.parameters(run.values)));
        if (args._tag === "Failure") return yield* finish(run, "failed", "InvalidRequest");
        const name = request.kind === "call" || request.kind === "stream" ? request.function : request.action;
        if (request.kind === "stream" && !backend.streamFunction)
            return yield* finish(run, "failed", "NotImplemented");
        const parameters = args.success;
        const id = fingerprint([scope, run.id, run.operation]);
        const isAction = request.kind !== "call" && request.kind !== "stream";
        const receipts = isAction ? owner?.externalReceipts?.get(name) : undefined;
        const signature = fingerprint([name, parameters, ...(receipts ? [receipts.sourceId] : [])]);
        const now = yield* Clock.currentTimeMillis;
        const windowMs = receipts
            ? Math.min(safeWindow, receipts.resultRetentionMs)
            : isAction && supportsActionRetry(backend, name)
              ? safeWindow
              : 0;
        const marker = dispatchMarker(run.dispatch, { id, signature, at: now, windowMs });
        if (!marker) return yield* finish(run, "uncertain", "Unconfirmed");
        const running: Run = {
            ...run,
            attempt: run.attempt + 1,
            attempts: (run.attempts ?? 0) + 1,
            dispatch: marker,
        };
        // Arm recovery before dispatching. A new owner will see this marker
        // even after a crash between the destination's commit and our receipt.
        if (!(yield* store.update(running))) return false;
        if (request.kind === "applyActions")
            return yield* dispatchBatch(backend, running, reply, request, parameters.items, !!run.dispatch);
        if (request.kind === "stream") {
            const stream = Effect.gen(function* () {
                let offset = 0;
                const decode = Schema.decodeUnknownEffect(
                    Schema.toEncoded(compileEffectSchemas(ir).functionReturnSchemas[name]!)
                );
                const items = backend.streamFunction!(name, parameters).pipe(
                    Stream.mapEffect((item) => decode(item, { onExcessProperty: "error" })),
                    Stream.groupedWithin(request.batchSize, request.flushMs),
                    Stream.runForEach((batch) =>
                        Effect.gen(function* () {
                            if (!(yield* store.emit(running, offset, batch)))
                                return yield* invalid("Delivery lease replaced.");
                            offset += batch.length;
                        })
                    )
                );
                // A quiet connection is not an abandoned dispatch. Stop
                // consuming as soon as a successor wins the version fence.
                const heartbeat = Effect.gen(function* () {
                    while (true) {
                        yield* Effect.sleep(30_000);
                        if (!(yield* store.renew(running))) return yield* invalid("Delivery lease replaced.");
                    }
                });
                const result = yield* Effect.result(Effect.raceFirst(items, heartbeat));
                if (result._tag === "Failure") {
                    const error = result.failure;
                    if (
                        offset === 0 &&
                        error instanceof BackendError &&
                        error.actionOutcome === "not-committed"
                    )
                        return yield* failed(running, error);
                    return yield* finish(
                        running,
                        "uncertain",
                        error instanceof BackendError ? error.kind : "InvalidResponse"
                    );
                }
                return yield* reply(running);
            });
            // Only detach after checkpointing the marker. If the final
            // storage write fails, recovery still sees an uncertain effect.
            yield* Scheduler.waitUntil(
                stream.pipe(
                    Effect.catch(() =>
                        Effect.logWarning("Stream checkpoint failed. Retaining the delivery lease.")
                    )
                )
            );
            return true;
        }
        if (request.kind === "call") {
            // There is no action receipt for a function. The zero-length
            // window above also covers crashes after an external side effect
            // but before we could checkpoint its response.
            const response = yield* Effect.result(backend.executeFunction(name, parameters));
            if (response._tag === "Failure") {
                const error = response.failure;
                if (error.retryable && error.actionOutcome !== "not-committed")
                    return yield* finish(running, "uncertain", error.kind);
                return yield* failed(running, error);
            }
            const codec = compileEffectSchemas(ir).functionReturnSchemas[name]!;
            const decoded = yield* Effect.result(
                Schema.decodeUnknownEffect(Schema.toEncoded(codec))(response.success, {
                    onExcessProperty: "error",
                })
            );
            if (decoded._tag === "Failure") return yield* finish(running, "uncertain", "InvalidResponse");
            return yield* reply(running, {
                values: request.result ? { ...run.values, [request.result]: decoded.success } : run.values,
            });
        }
        const response = yield* Effect.result(
            dispatchAction(
                backend,
                { id, name, parameters },
                run.dispatch && marker,
                owner,
                hosted ? (options.guard?.(run.id) ?? store.check?.(run.id, run.lease)) : undefined
            )
        );
        if (response._tag === "Failure")
            return yield* failed(running, response.failure, undefined, !!run.dispatch, name);
        const receipt = response.success;
        const values =
            request.kind === "applyAction" && request.result
                ? { ...run.values, [request.result]: receipt.result }
                : run.values;
        return yield* reply(running, { values });
    });
    const invoke = Effect.fn("Delivery.invoke")(function* (
        claim: Claim,
        request: Prepared,
        reply: Reply,
        prepare?: (source: DeliverySource) => Effect.Effect<Effect.Effect<void, BackendError>, BackendError>
    ) {
        const { run } = claim;
        if (request.kind === "notify") return yield* reply(run);
        let until: number | undefined;
        if (request.kind === "waitFor") {
            // Both clock-only and query waits measure relative deadlines from
            // the same persisted start. Activation never extends the timeout.
            const clock = request.clock;
            if (clock) {
                const at = yield* Effect.result(Effect.try(() => clock.resolve(run.values, run.started!)));
                if (at._tag === "Failure") return yield* finish(run, "failed", "InvalidRequest");
                until = at.success;
            }
            if (!request.query) {
                if (until === undefined) return yield* finish(run, "failed", "InvalidRequest");
                return until <= (yield* Clock.currentTimeMillis)
                    ? yield* reply(run)
                    : yield* store.update({ ...run, status: "sleeping", deadline: until });
            }
        }
        // No installer fallback, including after a restart or a revoked grant.
        const source: DeliverySource | undefined = hosted
            ? run.user === undefined
                ? undefined
                : options.forUser(run.user)
            : options;
        if (!source || source.backend.sourceId !== sourceId)
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "Forbidden");
        if (request.kind === "atomic") {
            if (!prepare) return yield* finish(run, "failed", "ContractChanged");
            // Opening the caller's view can prepare indexes, so do that before
            // taking the writer. The action authorizes on the actual transaction.
            // A lost acknowledgement is safe. Both the edits and the next
            // receiver are durable, or neither is and a later claim can retry.
            const result = yield* Effect.result(
                Effect.flatMap(prepare(source), (commit) => reply(run, { commit }))
            );
            if (result._tag === "Success") return result.success;
            if (!(result.failure instanceof BackendError)) return yield* result.failure;
            return yield* failed(run, result.failure);
        }
        if (request.kind === "waitFor" || request.kind === "snapshot")
            return yield* select(source, run, reply, request, claim.claimed, until);
        return yield* dispatch(source.backend, run, reply, request);
    });
    return { invoke, finish, failed };
}
