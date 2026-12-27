import {
    analyzeWorkflow,
    cloneDefinition,
    type OntologyIR,
    type WorkflowProgram,
} from "@party-stack/ontology-spec";
import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import {
    ontologyDefinitionContractSignature,
    type OntologyStorageError,
} from "@party-stack/ontology-storage";
import { Runtime, type RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Schema, Scope } from "effect";
import { fingerprint } from "./identity.js";
import { objectDocument, planScheduledRead as planRead } from "./query.js";
import { objectSubset } from "./subset.js";
import {
    invalid,
    workflowSignal,
    workflowStore,
    type Run,
    type WorkflowState,
    type WorkItem,
} from "./workflowStore.js";
import { BackendError, isUnknownActionOutcome, supportsActionRetry } from "./index.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedBackendService } from "./owned.js";
import type { WorkflowReporting, Submission } from "./workflowOntology.js";

type Values = Record<string, unknown>;
type Plan = ReturnType<typeof analyzeWorkflow>;
type Step = Plan["steps"][number];
type Waiting = Extract<Step, { kind: "waitFor" }>;
type Batch = Extract<Step, { kind: "forEach" }>;
type Action = Extract<Step, { kind: "invoke" }> | Batch;
type PlanRow = Record<string, unknown>;

/** Remote retries need an explicit provider guarantee. Missing or zero
 * means that an ambiguous dispatch cannot safely be sent again. */
export type WorkflowOptions = (
    | { owner: OwnedBackendService; recheckMs?: never }
    | { owner?: never; recheckMs: number }
) & {
    readonly backend: OntologyBackendService;
    readonly identity: string;
    readonly reporting?: WorkflowReporting;
    readonly resultRetentionMs?: number;
    readonly ir: OntologyIR;
};
export interface WorkflowRunner {
    readonly start: <P extends Values>(
        program: WorkflowProgram<P>,
        request: { readonly id: string; readonly parameters: NoInfer<P>; readonly submission?: Submission }
    ) => Effect.Effect<WorkflowState, RuntimeError | OntologyStorageError>;
    readonly state: (id: string) => Effect.Effect<WorkflowState | undefined, OntologyStorageError>;
}

const delay = (attempt: number, hint = 0) =>
    Math.max(
        Math.min(300_000, 1000 * 2 ** Math.min(attempt - 1, 9)),
        Number.isFinite(hint) ? Math.ceil(hint) : 0
    );
function fanout(step: Batch, rows: readonly PlanRow[]): WorkItem[] {
    const keys = new Set<string>();
    return rows.map((row) => {
        const raw = row[step.key];
        const key = step.keyType === "integer" ? (Number.isSafeInteger(raw) ? String(raw) : undefined) : raw;
        if (typeof key !== "string" || !key || keys.has(key))
            throw new TypeError("Expected unique keys in a workflow selection.");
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

const workflowScope = (identity: string, ir: OntologyIR) => fingerprint([identity, ir.id]);
/** Check for previously accepted runs, including after trigger removal. */
export const hasActiveWorkflows = (identity: string, ir: OntologyIR) =>
    Effect.map(workflowSignal(workflowScope(identity, ir)), (signal) => !!signal?.active);
export const hasWorkflowHistory = (identity: string, ir: OntologyIR) =>
    Effect.map(workflowSignal(workflowScope(identity, ir)), (signal) => signal !== undefined);

/** One active owner per service identity and runtime partition. The runner
 * persists the data program, never the closure that originally built it. */
export const makeWorkflowRunner = Effect.fn("Workflow.activate")(function* (
    options: WorkflowOptions
): Effect.fn.Return<
    WorkflowRunner,
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { owner, backend, identity, ir, recheckMs } = options;
    if (!identity.trim() || (owner === backend && (ir.policy || ir.context)))
        return yield* invalid("Provide a stable, authorized workflow principal.");
    if (!owner && (!Number.isSafeInteger(recheckMs) || recheckMs < 100))
        return yield* invalid("Configure a remote recheck interval of at least 100 milliseconds.");
    if (owner && backend.sourceId !== owner.sourceId)
        return yield* invalid("Workflow reads and notifications must share an authority.");
    const safeWindow = owner
        ? Math.min(owner.storage.resultRetentionMs, options.resultRetentionMs ?? Infinity)
        : (options.resultRetentionMs ?? 0);
    if (safeWindow < 0 || (safeWindow !== Infinity && !Number.isSafeInteger(safeWindow)))
        return yield* invalid("Invalid receipt retention.");
    const scope = workflowScope(identity, ir);
    const contract = fingerprint([backend.sourceId, ontologyDefinitionContractSignature(ir)]);
    const { scheduler } = yield* Runtime;
    const store = yield* workflowStore(scope, options.reporting);
    const cache = new Map<string, Plan>();
    const start: WorkflowRunner["start"] = (program, request) =>
        Effect.gen(function* () {
            const { id, parameters } = request;
            if (!id.trim()) return yield* invalid("Choose a stable run id.");
            const prepared = yield* Effect.try({
                try: () => {
                    const frozen = cloneDefinition(program);
                    const revision = fingerprint([contract, frozen]);
                    const plan = analyzeWorkflow(ir, frozen);
                    const schema = Schema.toEncoded(compileEffectStruct(ir, frozen.parameters));
                    const values = Schema.decodeUnknownSync(schema)(parameters, {
                        onExcessProperty: "error",
                    }) as Values;
                    return {
                        revision,
                        definition: { contract, program: frozen },
                        values,
                        input: fingerprint(values),
                        plan,
                    };
                },
                catch: () => invalid("Invalid workflow program or parameters."),
            });
            const { revision, definition, values, input, plan } = prepared;
            if (cache.size >= 64) cache.clear();
            cache.set(revision, plan);
            return yield* store.add(revision, definition, id, input, values, request.submission);
        });
    const planFor = Effect.fnUntraced(function* (key: string) {
        const plan = cache.get(key);
        if (plan) return plan;
        const definition = yield* store.definition(key);
        if (
            !definition ||
            definition.contract !== contract ||
            fingerprint([contract, definition.program]) !== key
        )
            return;
        const parsed = yield* Effect.result(Effect.try(() => analyzeWorkflow(ir, definition.program)));
        if (parsed._tag === "Failure") return;
        if (cache.size >= 64) cache.clear();
        cache.set(key, parsed.success);
        return parsed.success;
    });

    const finish = (run: Run, status: "failed" | "uncertain", failure: WorkflowState["failure"]) =>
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
        // A later rejection (e.g. after access was revoked) says nothing
        // about a previous attempt whose reply never arrived.
        const unknown = dispatch && (priorUnknown || isUnknownActionOutcome(error));
        const attempt = run.attempt + (dispatch ? 0 : 1);
        const deadline = Math.min(
            timeout ?? Number.MAX_SAFE_INTEGER,
            now + delay(attempt, error.retryAfterMs)
        );
        if (unknown && (!error.retryable || deadline - dispatch.at >= dispatch.windowMs))
            return yield* finish(run, "uncertain", error.kind);
        if (!error.retryable) return yield* finish(run, "failed", error.kind);
        return yield* store.update({
            ...run,
            status: "retrying",
            deadline,
            attempt,
            dispatch: unknown ? dispatch : undefined,
            failure: error.kind,
        });
    });
    const advance = Effect.fnUntraced(function* (plan: Plan, run: Run, values = run.values) {
        const step = run.step + 1;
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
        if (step < plan.steps.length)
            return yield* store.update({
                ...advanced,
                status: "pending",
                deadline: yield* Clock.currentTimeMillis,
            });
        const output = yield* Effect.result(Effect.try(() => plan.result?.(values)));
        if (output._tag === "Failure") return yield* finish(advanced, "failed", "InvalidProgram");
        return yield* store.update({
            ...advanced,
            status: "completed",
            result: output.success,
            deadline: undefined,
        });
    });
    const timeout = (step: Waiting, run: Run) =>
        step.timeoutMs === undefined
            ? undefined
            : Math.min(Number.MAX_SAFE_INTEGER, run.started! + step.timeoutMs);
    const select = Effect.fnUntraced(function* (run: Run, epoch: number, plan: Plan, step: Waiting | Batch) {
        const until = step.kind === "waitFor" ? timeout(step, run) : undefined;
        if (until !== undefined && until <= (yield* Clock.currentTimeMillis))
            return yield* finish(run, "failed", "Timeout");
        const source = planRead(
            backend,
            ir,
            step.query,
            (data) => data[step.name] as PlanRow[],
            inputsFor(step, run.values)
        );
        const answer = yield* Effect.result(source.read);
        if (answer._tag === "Failure") return yield* failed(run, answer.failure, until);
        const { rows, next } = answer.success;
        if (!Array.isArray(rows)) return yield* finish(run, "failed", "InvalidResponse");
        const now = yield* Clock.currentTimeMillis;
        if (step.kind === "waitFor") {
            if (until !== undefined && until <= now) return yield* finish(run, "failed", "Timeout");
            if (rows.length) return yield* advance(plan, run);
            const wake = Math.min(
                next ?? Infinity,
                until ?? Infinity,
                recheckMs === undefined ? Infinity : now + recheckMs
            );
            return yield* store.update({
                ...run,
                status: "waiting",
                observed: epoch,
                deadline: wake === Infinity ? undefined : wake,
                attempt: 0,
                failure: undefined,
            });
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
            items.success
        );
    });
    const dispatch = Effect.fnUntraced(function* (run: Run, plan: Plan, step: Action) {
        const item = run.batch ? yield* store.item(run, run.batch.index) : undefined;
        if (run.batch && !item) return yield* finish(run, "failed", "InvalidProgram");
        const args = yield* Effect.result(
            Effect.try(() => (step.kind === "invoke" ? step.parameters(run.values) : item!.parameters))
        );
        if (args._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
        const name = step.action;
        const parameters = args.success;
        const id = fingerprint([scope, run.id, run.program, run.step, item?.key]);
        const signature = fingerprint([name, parameters]);
        const now = yield* Clock.currentTimeMillis;
        const windowMs = supportsActionRetry(backend, name) ? safeWindow : 0;
        if (
            run.dispatch &&
            (run.dispatch.id !== id ||
                run.dispatch.signature !== signature ||
                now - run.dispatch.at >= Math.min(run.dispatch.windowMs, windowMs))
        )
            return yield* finish(run, "uncertain", "Unconfirmed");
        const running: Run = {
            ...run,
            attempt: run.attempt + 1,
            attempts: (run.attempts ?? 0) + 1,
            dispatch: run.dispatch ?? { id, signature, at: now, windowMs },
        };
        // Arm recovery before dispatching. A new owner will see this marker
        // even after a crash between the destination's commit and our receipt.
        if (!(yield* store.update(running))) return false;
        const reply = yield* Effect.result(backend.applyAction({ id, name, parameters }));
        if (reply._tag === "Failure") return yield* failed(running, reply.failure, undefined, !!run.dispatch);
        const receipt = reply.success;
        if (receipt.operationId !== id || receipt.outcome !== "committed")
            return yield* finish(running, "uncertain", "InvalidResponse");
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
            step.kind === "invoke" && step.result
                ? { ...run.values, [step.result]: receipt.result }
                : run.values;
        return yield* advance(plan, running, values);
    });
    const sleep = Effect.fnUntraced(function* (run: Run, plan: Plan, step: Extract<Step, { kind: "sleep" }>) {
        // The first claim persisted started before evaluating this expression.
        // A restart or a duplicate alarm must never reset a relative delay.
        const resolved = yield* Effect.result(Effect.try(() => step.deadline(run.values, run.started!)));
        if (resolved._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
        if (resolved.success <= (yield* Clock.currentTimeMillis)) return yield* advance(plan, run);
        return yield* store.update({ ...run, status: "sleeping", deadline: resolved.success });
    });
    const runDue = Effect.gen(function* () {
        for (let i = 0; i < 32; i++) {
            const claim = yield* store.claim;
            if (!claim) return;
            const { run, epoch } = claim;
            const plan = yield* planFor(run.program);
            const step = plan?.steps[run.step];
            if (!plan || !step) {
                yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
                continue;
            }
            if (step.kind === "sleep") yield* sleep(run, plan, step);
            else if (step.kind === "waitFor" || (step.kind === "forEach" && !run.batch))
                yield* select(run, epoch, plan, step);
            else yield* dispatch(run, plan, step);
        }
    });
    const session = yield* Scope.fork(yield* Effect.scope);
    yield* Effect.gen(function* () {
        if (owner) {
            const document = objectDocument(ir.objectTypes.map((o) => objectSubset(o.name)));
            yield* owner.storage.invalidateOnWrite(document, () => store.invalidate);
        }
        yield* scheduler.register("workflow:" + scope, { next: store.next, runDue });
        yield* store.reopen;
    }).pipe(
        Scope.provide(session),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(session, exit) : Effect.void))
    );
    return { start, state: store.state };
});
