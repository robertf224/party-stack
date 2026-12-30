import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import { maintainFromStorage, sharedReadScope, type Projection } from "@party-stack/ontology-backend/owned";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import {
    durableSelection,
    queryInterests,
    planScheduledRead as planRead,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import {
    analyzeDelivery,
    cloneDefinition,
    type OntologyIR,
    type DeliveryPlan,
    type ModuleRelease,
} from "@party-stack/ontology-spec";
import { compileEffectSchemas, compileEffectStruct } from "@party-stack/ontology-spec/effect";
import {
    ontologyDefinitionContractSignature,
    type OntologyStorageError,
} from "@party-stack/ontology-storage";
import { Scheduler, Runtime, type RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Schema, Scope, Stream } from "effect";
import {
    afterFailure,
    dispatchAction,
    dispatchMarker,
    receiptWindow,
    retryTime,
    sourceIssue,
    type SubscriptionSource,
} from "./delivery.js";
import {
    invalid,
    type Definition,
    type DeliveryStore,
    type ContinuationOwner,
    type Receive,
    type Claim,
    deliveryStore,
    type Run,
    type DeliveryState,
    type WorkItem,
} from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import { decodeDelivery } from "./ledger.js";
import type { Submission } from "./events.js";
import type { QuerySnapshot } from "./types.js";
import type { UserId } from "@party-stack/ontology-spec/utils";

type Values = Record<string, unknown>;
type Plan = { definition: DeliveryPlan<unknown>; receivers: ReturnType<typeof analyzeDelivery> } & Pick<
    Definition,
    "functions"
>;
type Step = Plan["receivers"][number]["request"];
type Waiting = Extract<Step, { kind: "waitFor" }>;
type Batch = Extract<Step, { kind: "forEach" }>;
type DispatchStep = Extract<Step, { kind: "applyAction" | "call" | "stream" }> | Batch;
type PlanRow = Record<string, unknown>;

export type DeliveryOptions = SubscriptionSource & {
    readonly ir: OntologyIR;
};
type DeliverySource = Pick<SubscriptionSource, "backend" | "maintain"> & {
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
        plan: DeliveryPlan<unknown>,
        source: DeliverySource
    ) => Effect.Effect<Effect.Effect<void, BackendError>, BackendError>;
}
export interface DeliveryRunner {
    readonly start: (
        program: DeliveryPlan<unknown>,
        request: {
            readonly id: string;
            readonly parameters: Values;
            readonly at?: number;
            readonly submission?: Submission;
        }
    ) => Effect.Effect<DeliveryState, BackendError | RuntimeError | OntologyStorageError>;
    readonly state: (id: string) => Effect.Effect<DeliveryState | undefined, BackendError>;
}

function fanout(step: Batch, rows: readonly PlanRow[]): WorkItem[] {
    const keys = new Set<string>();
    return rows.map((row) => {
        const raw = row[step.key];
        const key = step.keyType === "integer" ? (Number.isSafeInteger(raw) ? String(raw) : undefined) : raw;
        if (typeof key !== "string" || !key || keys.has(key))
            throw new TypeError("Expected unique keys in a delivery selection.");
        keys.add(key);
        return {
            key,
            parameters: Object.fromEntries(
                step.parameters.flatMap((name) => (Object.hasOwn(row, name) ? [[name, row[name]]] : []))
            ),
        };
    });
}
const inputsFor = (step: Waiting | Batch, values: Values) =>
    step.query.inputs?.length
        ? Object.fromEntries(
              step.query.inputs.flatMap(({ name }) =>
                  Object.hasOwn(values, name) ? [[name, values[name]]] : []
              )
          )
        : undefined;

export const deliveryScope = (identity: string, ir: OntologyIR) => fingerprint([identity, ir.id]);

/** The scheduling authority is a subscription over the private execution ontology.
 * A caller can close this scope at any instruction and reopen from durable state. */
export const activateDeliveries = Effect.fn("Delivery.activate")(function* (
    options: DeliveryOptions | HostedDeliveries,
    projection?: { readonly owner?: ContinuationOwner; readonly receive?: Receive; readonly retired: boolean }
): Effect.fn.Return<
    { runner: DeliveryRunner; store: DeliveryStore },
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { owner, identity, ir } = options;
    const hosted = "forUser" in options;
    if (!hosted) {
        const issue = sourceIssue(ir, options);
        if (issue) return yield* invalid(issue);
    }
    const recheckMs = hosted ? undefined : options.recheckMs;
    const safeWindow = receiptWindow(options);
    const scope = deliveryScope(identity, ir);
    const sourceId = hosted ? options.owner.sourceId : options.backend.sourceId;
    const contract = fingerprint([sourceId, ontologyDefinitionContractSignature(ir)]);
    // Pin each function independently. A substitution can block a pending
    // call, but must not strand a confirmed result before the next action.
    const binding = (name: string) => {
        if (!hosted || !Object.hasOwn(options.functions, name)) return;
        const fn = options.functions[name];
        const env =
            options.environments && Object.hasOwn(options.environments, name)
                ? options.environments[name]
                : undefined;
        return fingerprint(env ? [fn, env] : fn);
    };
    const versions = (program: DeliveryPlan<unknown>) => {
        if (!hosted) return;
        const calls = Object.values(program.receivers).flatMap(({ request: s }) => {
            if (s.kind !== "call" && s.kind !== "stream") return [];
            const version = binding(s.function);
            if (!version) throw new TypeError("Unbound delivery function.");
            return [[s.function, version] as const];
        });
        return calls.length ? Object.fromEntries(calls) : undefined;
    };
    const revisionOf = ({ contract, program, functions }: Definition) =>
        fingerprint(functions ? [contract, program, functions] : [contract, program]);
    const store: DeliveryStore = yield* deliveryStore(
        scope,
        projection?.receive,
        (lease) => resume(lease),
        projection?.owner
    );
    const cache = new Map<string, Plan>();
    const start: DeliveryRunner["start"] = (program, request) =>
        Effect.gen(function* () {
            const { id, parameters } = request;
            const user = yield* CurrentUser;
            if (hosted && user === undefined) return yield* invalid("Expected a delivery submitter.");
            if (!id.trim()) return yield* invalid("Choose a stable run id.");
            const prepared = yield* Effect.try({
                try: () => {
                    const frozen = cloneDefinition(program);
                    const functions = versions(frozen);
                    const definition = { contract, program: frozen, ...(functions && { functions }) };
                    const revision = revisionOf(definition);
                    const plan = { definition: frozen, receivers: analyzeDelivery(ir, frozen), functions };
                    if (!hosted && plan.receivers.some((r) => r.request.kind === "atomic"))
                        throw new TypeError("Atomic edits need an installed action implementation.");
                    const schema = Schema.toEncoded(compileEffectStruct(ir, frozen.parameters));
                    const values = Schema.decodeUnknownSync(schema)(parameters, {
                        onExcessProperty: "error",
                    }) as Values;
                    return {
                        revision,
                        definition,
                        values,
                        input: fingerprint([values, user]),
                        plan,
                    };
                },
                catch: () => invalid("Invalid delivery program or parameters."),
            });
            const { revision, definition, values, input, plan } = prepared;
            if (cache.size >= 64) cache.clear();
            cache.set(revision, plan);
            return yield* store.add(
                revision,
                definition,
                id,
                input,
                values,
                request.submission,
                user,
                request.at
            );
        });
    const planFor = Effect.fnUntraced(function* (key: string) {
        const plan = cache.get(key);
        if (plan) return plan;
        const definition = yield* store.definition(key);
        if (!definition || definition.contract !== contract || revisionOf(definition) !== key) return;
        const parsed = yield* Effect.result(
            Effect.try(() => {
                const program = decodeDelivery(ir, definition.program);
                return {
                    definition: program,
                    receivers: analyzeDelivery(ir, program),
                    functions: definition.functions,
                };
            })
        );
        if (parsed._tag === "Failure") return;
        if (cache.size >= 64) cache.clear();
        const restored = parsed.success;
        cache.set(key, restored);
        return restored;
    });

    const finish = (run: Run, status: "failed" | "uncertain", failure: DeliveryState["failure"]) =>
        store.update({ ...run, status, deadline: undefined, failure });
    const failed = Effect.fnUntraced(function* (
        run: Run,
        error: unknown,
        timeout?: number,
        priorUnknown = false
    ) {
        if (!(error instanceof BackendError)) return yield* finish(run, "failed", "InvalidProgram");
        const now = yield* Clock.currentTimeMillis;
        const { dispatch } = run;
        const attempt = run.attempt + (dispatch ? 0 : 1);
        const deadline = Math.min(
            timeout ?? Number.MAX_SAFE_INTEGER,
            retryTime(now, attempt, error.retryAfterMs)
        );
        const outcome = afterFailure(error, deadline, dispatch, priorUnknown);
        if (outcome.status !== "retrying") return yield* finish(run, outcome.status, error.kind);
        return yield* store.update({
            ...run,
            status: "retrying",
            deadline,
            attempt,
            dispatch: outcome.dispatch,
            failure: error.kind,
        });
    });
    const advance = Effect.fnUntraced(function* (
        plan: Plan,
        run: Run,
        {
            values = run.values,
            edge = "then",
            commit,
        }: {
            values?: Values;
            edge?: "then" | "otherwise" | "timeout";
            commit?: Effect.Effect<void, BackendError>;
        } = {}
    ) {
        const receiver = plan.receivers[run.step]!;
        const matched = edge === "then" && receiver.request.kind === "waitFor";
        const next = receiver[edge];
        const step = next ?? plan.receivers.length;
        const advanced = {
            ...run,
            step,
            values,
            dispatch: undefined,
            batch: undefined,
            attempt: 0,
            started: undefined,
            failure: undefined,
        };
        if (next !== undefined)
            return yield* store.update(
                {
                    ...advanced,
                    status: "pending",
                    deadline: yield* Clock.currentTimeMillis,
                },
                { matched, commit }
            );
        const output = yield* Effect.result(Effect.try(() => receiver.output?.(values)));
        if (output._tag === "Failure") return yield* finish(advanced, "failed", "InvalidProgram");
        return yield* store.update(
            {
                ...advanced,
                status: "completed",
                result: output.success,
                deadline: undefined,
            },
            { matched, commit }
        );
    });
    // Expiry and matching race for the same receipt version. A timeout
    // receiver must not signal a positive match to other subscribers.
    const expired = (plan: Plan, run: Run) =>
        plan.receivers[run.step]?.timeout !== undefined
            ? advance(plan, run, { edge: "timeout" })
            : finish(run, "failed", "Timeout");
    const timeout = (step: Waiting, run: Run) =>
        step.timeoutMs === undefined
            ? undefined
            : Math.min(Number.MAX_SAFE_INTEGER, run.started! + step.timeoutMs);
    const select = Effect.fnUntraced(function* (
        { backend, maintain, principal }: DeliverySource,
        run: Run,
        plan: Plan,
        step: Waiting | Batch,
        claimed: QueryWrites | null
    ) {
        const until = step.kind === "waitFor" ? timeout(step, run) : undefined;
        const inputs = inputsFor(step, run.values);
        if (owner && step.kind === "waitFor") {
            // A match shares one bit, never the observer's authority, data or
            // continuation. Recheck admission on the follower's own wake too.
            let scope: string | undefined;
            if (principal) {
                const admitted = yield* Effect.result(principal);
                if (admitted._tag === "Failure") return yield* failed(run, admitted.failure, until);
                scope = sharedReadScope(admitted.success.projection, step.query);
            }
            const privateKey = () => fingerprint([1, contract, run.user, step.query, inputs]);
            const key = scope ? fingerprint([2, contract, scope, step.query, inputs]) : privateKey();
            if (
                run.observation?.kind === "matched" &&
                (run.observation.key === key ||
                    (scope !== undefined && run.observation.key === privateKey())) &&
                (until === undefined || run.observation.at < until)
            )
                return yield* advance(plan, run);
            if (until !== undefined && until <= (yield* Clock.currentTimeMillis))
                return yield* expired(plan, run);
            const dependencies = yield* queryInterests(ir, step.query, inputs, run.user);
            const observation = yield* store.listen(run, dependencies, key);
            if (!observation) return false;
            if (observation.kind === "matched")
                return yield* until !== undefined && until <= observation.at
                    ? expired(plan, run)
                    : advance(plan, run);
            if (observation.kind !== "read")
                return yield* store.update({
                    ...run,
                    status: "waiting",
                    deadline: until,
                    attempt: 0,
                    failure: undefined,
                });
        } else if (until !== undefined && until <= (yield* Clock.currentTimeMillis))
            return yield* expired(plan, run);
        const project = (value: Values) => value[step.name] as PlanRow[];
        const source = planRead(backend.query, ir, step.query, project, inputs);
        const read = Effect.gen(function* (): Effect.fn.Return<
            QuerySnapshot<PlanRow>,
            BackendError | RuntimeError
        > {
            // A wait resumes on its first match. Its committed prior result is
            // always empty. A fanout, by contrast, consumes a full snapshot once.
            const local = owner && owner === backend && !owner.readLimits && !ir.context && !ir.policy;
            const plan = maintain ?? (local ? maintainFromStorage(owner.storage, { ir }) : undefined);
            if (owner && step.kind === "waitFor" && plan) {
                const delta = yield* plan(
                    step.query,
                    durableSelection(step.query, inputs, {
                        ...store.waitState(run.id),
                        contract: fingerprint([1, contract, run.program, run.user, run.step, inputs]),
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
        if (step.kind === "waitFor") {
            if (until !== undefined && until <= now) return yield* expired(plan, run);
            if (rows.length) return yield* advance(plan, run);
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
        if (!rows.length) return yield* advance(plan, run);
        const items = yield* Effect.result(Effect.try(() => fanout(step, rows)));
        if (items._tag === "Failure") return yield* finish(run, "failed", "InvalidResponse");
        return yield* store.update(
            {
                ...run,
                status: "pending",
                deadline: now,
                batch: { index: 0, count: rows.length },
                attempt: 0,
                failure: undefined,
            },
            { batch: items.success }
        );
    });
    const dispatch = Effect.fnUntraced(function* (
        backend: SubscriptionSource["backend"],
        run: Run,
        plan: Plan,
        step: DispatchStep
    ) {
        const item = run.batch ? yield* store.item(run, run.batch.index) : undefined;
        if (run.batch && !item) return yield* finish(run, "failed", "InvalidProgram");
        const args = yield* Effect.result(
            Effect.try(() => (step.kind === "forEach" ? item!.parameters : step.parameters(run.values)))
        );
        if (args._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
        const name = step.kind === "call" || step.kind === "stream" ? step.function : step.action;
        if (step.kind === "stream" && !backend.streamFunction)
            return yield* finish(run, "failed", "NotImplemented");
        const parameters = args.success;
        const id = fingerprint([scope, run.id, run.program, run.step, item?.key]);
        const signature = fingerprint([name, parameters]);
        const now = yield* Clock.currentTimeMillis;
        const windowMs =
            !(step.kind === "call" || step.kind === "stream") && supportsActionRetry(backend, name)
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
        if (step.kind === "stream") {
            const stream = Effect.gen(function* () {
                let offset = 0;
                const decode = Schema.decodeUnknownEffect(
                    Schema.toEncoded(compileEffectSchemas(ir).functionReturnSchemas[name]!)
                );
                const items = backend.streamFunction!(name, parameters).pipe(
                    Stream.mapEffect((item) => decode(item, { onExcessProperty: "error" })),
                    Stream.groupedWithin(step.batchSize, step.flushMs),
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
                return yield* advance(plan, running);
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
        if (step.kind === "call") {
            // There is no action receipt for a function. The zero-length
            // window above also covers crashes after an external side effect
            // but before we could checkpoint its response.
            const reply = yield* Effect.result(backend.executeFunction(name, parameters));
            if (reply._tag === "Failure") {
                const error = reply.failure;
                if (error.retryable && error.actionOutcome !== "not-committed")
                    return yield* finish(running, "uncertain", error.kind);
                return yield* failed(running, error);
            }
            const codec = compileEffectSchemas(ir).functionReturnSchemas[name]!;
            const decoded = yield* Effect.result(
                Schema.decodeUnknownEffect(Schema.toEncoded(codec))(reply.success, {
                    onExcessProperty: "error",
                })
            );
            if (decoded._tag === "Failure") return yield* finish(running, "uncertain", "InvalidResponse");
            return yield* advance(plan, running, {
                values: step.result ? { ...run.values, [step.result]: decoded.success } : run.values,
            });
        }
        const reply = yield* Effect.result(
            dispatchAction(
                backend,
                { id, name, parameters },
                run.dispatch && marker,
                owner,
                hosted ? (options.guard?.(run.id) ?? store.check?.(run.id, run.version)) : undefined
            )
        );
        if (reply._tag === "Failure") return yield* failed(running, reply.failure, undefined, !!run.dispatch);
        const receipt = reply.success;
        if (run.batch && run.batch.index + 1 < run.batch.count)
            return yield* store.update({
                ...running,
                status: "pending",
                dispatch: undefined,
                batch: { ...run.batch, index: run.batch.index + 1 },
                attempt: 0,
                failure: undefined,
                deadline: yield* Clock.currentTimeMillis,
            });
        const values =
            step.kind === "applyAction" && step.result
                ? { ...run.values, [step.result]: receipt.result }
                : run.values;
        return yield* advance(plan, running, { values });
    });
    const sleep = Effect.fnUntraced(function* (run: Run, plan: Plan, step: Extract<Step, { kind: "sleep" }>) {
        // The first claim persisted started before evaluating this expression.
        // A restart or a duplicate alarm must never reset a relative delay.
        const resolved = yield* Effect.result(Effect.try(() => step.deadline(run.values, run.started!)));
        if (resolved._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
        if (resolved.success <= (yield* Clock.currentTimeMillis)) return yield* advance(plan, run);
        return yield* store.update({ ...run, status: "sleeping", deadline: resolved.success });
    });
    const resume = Effect.fn("Delivery.resume")(function* (claim: Claim) {
        const { run } = claim;
        const plan = yield* planFor(run.program);
        const step = plan?.receivers[run.step]?.request;
        if (!plan || !step)
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        if (
            (step.kind === "call" || step.kind === "stream") &&
            hosted &&
            (!plan.functions ||
                !Object.hasOwn(plan.functions, step.function) ||
                plan.functions[step.function] !== binding(step.function))
        )
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        if (step.kind === "if") {
            const selected = yield* Effect.result(Effect.try(() => step.test(run.values)));
            if (selected._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
            return yield* advance(plan, run, { edge: selected.success ? "then" : "otherwise" });
        }
        if (step.kind === "sleep") return yield* sleep(run, plan, step);
        // No installer fallback, including after a restart or a revoked grant.
        const source: DeliverySource | undefined = hosted
            ? run.user === undefined
                ? undefined
                : options.forUser(run.user)
            : options;
        if (!source || source.backend.sourceId !== sourceId)
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "Forbidden");
        if (step.kind === "atomic") {
            if (!hosted || !options.prepareAtomic) return yield* finish(run, "failed", "ContractChanged");
            // Opening the caller's view can prepare indexes, so do that before
            // taking the writer. The action authorizes on the actual transaction.
            // A lost acknowledgement is safe. Both the edits and the next
            // receiver are durable, or neither is and a later claim can retry.
            const result = yield* Effect.result(
                Effect.flatMap(options.prepareAtomic(run, plan.definition, source), (commit) =>
                    advance(plan, run, { commit })
                )
            );
            if (result._tag === "Success") return result.success;
            if (!(result.failure instanceof BackendError)) return yield* result.failure;
            return yield* failed(run, result.failure);
        }
        if (step.kind === "waitFor" || (step.kind === "forEach" && !run.batch))
            return yield* select(source, run, plan, step, claim.claimed);
        return yield* dispatch(source.backend, run, plan, step);
    });
    const runner = { start, state: store.state };
    if (projection?.retired && !store.initial?.active) return { store, runner };
    const session = yield* Scope.fork(yield* Effect.scope);
    yield* Effect.gen(function* () {
        if (owner) yield* store.observe(owner);
        yield* store.recover;
        yield* store.activate;
    }).pipe(
        Scope.provide(session),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(session, exit) : Effect.void))
    );
    return { runner, store };
});
