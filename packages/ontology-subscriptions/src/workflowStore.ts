import {
    deploy,
    type OwnedReadTransaction,
    type OwnedBackendService,
    type OwnedStorageTransaction,
} from "@party-stack/ontology-backend/owned";
import {
    forgetQueryState,
    mergeWrites,
    type DurableResult,
    type QueryWrites,
} from "@party-stack/ontology-backend/query";
import { lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { hasOntologyStorage } from "@party-stack/ontology-storage/module";
import { transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { fingerprint } from "./identity.js";
import { observeInterests } from "./interests.js";
import { ownedQuery } from "./owned.js";
import {
    executionOntology,
    executionRelease,
    previousExecution,
    type Execution,
    type Source,
} from "./workflowModule.js";
import type { Dispatch } from "./delivery.js";
import type { Submission } from "./workflowOntology.js";
import type { BackendErrorKind } from "@party-stack/ontology-backend";
import type { WorkflowProgram } from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;

export interface WorkflowState {
    readonly id: string;
    /** Digest of the program accepted when this id first started. */
    readonly program: string;
    readonly step: number;
    readonly status:
        | "pending"
        | "running"
        | "sleeping"
        | "waiting"
        | "retrying"
        | "completed"
        | "failed"
        | "uncertain";
    readonly attempt: number;
    /** Only a confirmed final step can publish a result. */
    readonly result?: Values;
    readonly failure?: BackendErrorKind | "Timeout" | "ContractChanged" | "Unconfirmed" | "InvalidProgram";
    readonly deadline?: number;
}

export interface Run extends WorkflowState {
    submission: Submission & { steps: number; created: number; requestedBy?: string };
    /** Only the stable authenticated identity resumes a run. Kept in the
     * private continuation until completion, preserving integer ids. */
    user?: UserId;
    attempts?: number;
    input: string;
    values: Values;
    version: number;
    started?: number;
    interests?: string[];
    dirty?: boolean;
    /** Identities pending since the last successful wait. Null requests a full read. */
    writes?: QueryWrites | null;
    batch?: { index: number; count: number };
    /** Saved before crossing the action boundary. A crash leaves it in place. */
    dispatch?: Dispatch;
}
export interface WorkItem {
    key: string;
    parameters: Values;
}
export interface Definition {
    functions?: Readonly<Record<string, string>>;
    contract: string;
    program: WorkflowProgram;
}
const expose = (run: Run): WorkflowState => {
    const {
        submission: _submission,
        user: _user,
        attempts: _attempts,
        input: _,
        values: _v,
        version: _i,
        started: _s,
        interests: _o,
        dirty: _dirty,
        writes: _writes,
        batch: _b,
        dispatch: _d,
        ...visible
    } = run;
    return visible;
};
export const invalid = (reason: string) =>
    new RuntimeError({ operation: "workflow", cause: new Error(reason) });
const itemId = (run: Run, index: number) => JSON.stringify([run.id, run.step, index]);

// Payloads belong to the interpreter. The schedule, cursor, lifecycle and
// public fields have one source of truth, a normal WorkflowRun object.
type Continuation = Pick<
    Run,
    "user" | "attempt" | "values" | "started" | "dispatch" | "batch" | "result" | "writes"
>;
const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);
const finished = (run: Run) =>
    run.status === "completed" || run.status === "failed" || run.status === "uncertain";
function resumeData(run: Run): Continuation {
    return finished(run)
        ? { attempt: run.attempt, values: {}, result: run.result }
        : {
              user: run.user,
              writes: run.writes,
              attempt: run.attempt,
              values: run.values,
              started: run.started,
              dispatch: run.dispatch,
              batch: run.batch,
          };
}
function encode(run: Run, ms: number): Execution {
    const { submission, deadline, status } = run;
    const updatedAt = instant(ms);
    const ready = status === "waiting" && run.dirty ? Math.min(ms, deadline ?? ms) : deadline;
    const done = finished(run);
    const continuation = resumeData(run);
    return {
        id: run.id,
        action: submission.action,
        status,
        ...(submission.requestedBy !== undefined && { requestedBy: submission.requestedBy }),
        step: run.step,
        steps: submission.steps,
        attempts: run.attempts ?? 0,
        createdAt: instant(submission.created),
        updatedAt,
        ...(done && { finishedAt: updatedAt }),
        ...(run.failure && { failure: run.failure }),
        ...(!done && ready !== undefined && { readyAt: instant(ready) }),
        ...(!done &&
            status !== "running" &&
            status !== "pending" &&
            deadline !== undefined && { wakeAt: instant(deadline) }),
        interests: done ? [] : (run.interests ?? []),
        dirty: !done && !!run.dirty,
        version: run.version,
        input: run.input,
        program: run.program,
        continuation,
    };
}
function decode(row: Execution): Run {
    const cursor = row.continuation as Continuation;
    return {
        id: row.id,
        program: row.program,
        input: row.input,
        step: row.step,
        status: row.status,
        submission: {
            action: row.action,
            requestedBy: row.requestedBy,
            created: row.createdAt.epochMilliseconds,
            steps: row.steps,
        },
        version: row.version,
        attempts: row.attempts,
        ...cursor,
        ...(row.failure && { failure: row.failure as WorkflowState["failure"] }),
        ...(row.readyAt && { deadline: row.readyAt.epochMilliseconds }),
        interests: row.interests,
        dirty: row.dirty,
    };
}
const readRun = (tx: OwnedReadTransaction, id: string) =>
    Effect.map(tx.get("WorkflowRun", id), (row) => row && decode(row as Execution));
const readSource = (tx: OwnedReadTransaction) =>
    Effect.map(tx.get("WorkflowSource", "domain"), (value) => value as Source | undefined);
const lockSource = (tx: OwnedStorageTransaction) =>
    Effect.map(
        tx.get("WorkflowSource", "domain", { forUpdate: true }),
        (s) => (s as Source | undefined) ?? { id: "domain", active: 0 }
    );

// Bound membership independently of the number of sleeping runs. If
// deadlines tie, service matching writes before newly queued timers.
const clock = queryBuilder<typeof executionOntology.Type>()
    .from({ r: "WorkflowRun" })
    .where(({ r }) => lte(r.readyAt, now()))
    .orderBy(({ r }) => r.readyAt)
    .orderBy(({ r }) => r.dirty, "desc")
    .limit(32)
    .select(({ r }) => ({ id: r.id, version: r.version }));

const address = (scope: string) =>
    Effect.map(Runtime, ({ namespace, owner, tables }) => {
        const partition = fingerprint([owner, namespace, scope]);
        return { partition, namespace: "workflow-" + partition, tables };
    });
export const installedWorkflows = (scope: string) =>
    Effect.flatMap(address(scope), ({ tables, namespace }) => hasOntologyStorage(tables, namespace));

export type WorkflowStore = Effect.Success<ReturnType<typeof workflowStore>>;
export const workflowStore = Effect.fn("Workflow.store")(function* (scope: string) {
    const { tables, namespace, partition } = yield* address(scope);
    // Keep the execution component private. Its module has its own schema
    // and upgrade fence but enlists in the domain's existing transaction.
    const installation = yield* deploy(executionRelease, {
        namespace,
        adopt: [previousExecution.revision],
        history: { maxCommits: 0 },
    });
    const database = yield* installation.open;
    const { storage } = database;
    const ready = ownedQuery(database, clock);
    const initial = yield* storage.read(readSource);
    const find = (id: string) => storage.read((tx) => readRun(tx, id));
    const state = (id: string) => Effect.map(find(id), (run) => run && expose(run));
    const persist = (tx: OwnedStorageTransaction, run: Run) =>
        Effect.flatMap(Clock.currentTimeMillis, (ms) => tx.put("WorkflowRun", encode(run, ms)));
    const add = Effect.fnUntraced(function* (
        program: string,
        definition: Definition,
        id: string,
        input: string,
        values: Values,
        submission?: Submission,
        user?: UserId
    ) {
        const write = (tx: OwnedStorageTransaction) =>
            Effect.gen(function* () {
                const current = yield* lockSource(tx);
                const prior = yield* readRun(tx, id);
                if (prior) {
                    if (prior.input !== input)
                        return yield* invalid("Run id already belongs to a different input.");
                    return expose(prior);
                }
                if (!(yield* tx.get("WorkflowProgram", program)))
                    yield* tx.put("WorkflowProgram", { id: program, payload: definition });
                const created = yield* Clock.currentTimeMillis;
                const run: Run = {
                    id,
                    program,
                    input,
                    values,
                    deadline: created,
                    step: 0,
                    attempt: 0,
                    version: 0,
                    status: "pending",
                    user,
                    submission: {
                        action: submission?.action ?? "workflow",
                        requestedBy: user === undefined ? undefined : replicaOwner({ user }),
                        steps: definition.program.steps.length,
                        created,
                    },
                };
                yield* persist(tx, run);
                yield* tx.put("WorkflowSource", { ...current, active: current.active + 1 });
                return expose(run);
            });
        return yield* (yield* transactionMode(tables))
            ? storage.inTransaction(write)
            : storage.transaction(write);
    });
    const locked = (tx: OwnedStorageTransaction, id: string) =>
        Effect.map(tx.get("WorkflowRun", id, { forUpdate: true }), (row) => row && decode(row as Execution));
    // A lease is an internal compare-and-set, never an invocable action.
    // Replaying a claim receipt could otherwise grant the same lease twice.
    const claim = (row: { id: string; version: number }) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const prior = yield* locked(tx, row.id);
                if (!prior || prior.version !== row.version) return;
                const ms = yield* Clock.currentTimeMillis;
                if (prior.deadline === undefined || prior.deadline > ms) return;
                const run: Run = {
                    ...prior,
                    status: "running",
                    version: prior.version + 1,
                    deadline: ms + 60_000,
                    dirty: false,
                    // Leave the listener installed. A writer between this claim
                    // and listen() belongs to the next pass as well.
                    writes: undefined,
                    started: prior.started ?? ms,
                };
                yield* persist(tx, run);
                // A new wait, interrupted claim or failed read re-establishes
                // evidence. A timed wake of a clean wait has no data changes.
                const claimed =
                    prior.status === "waiting" ? (prior.dirty ? (prior.writes ?? null) : []) : null;
                return { run, claimed };
            })
        );

    // Install before reading. A matching write between installation and
    // persisting the continuation leaves the wait dirty for another pass.
    const listen = (run: Run, interests: string[]) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const prior = yield* locked(tx, run.id);
                if (!prior || prior.version !== run.version || prior.status !== "running") return false;
                yield* tx.patch("WorkflowRun", run.id, [{ path: ["interests"], value: interests }]);
                return true;
            })
        );
    const observe = Effect.fnUntraced(function* (source: OwnedBackendService) {
        yield* observeInterests(
            source,
            tables,
            (where) => storage.inTransaction((tx) => tx.loadSubset("WorkflowRun", { where }, ["id"])),
            (id, writes) =>
                storage.inTransaction((tx) =>
                    Effect.gen(function* () {
                        const prior = yield* locked(tx, id);
                        if (!prior?.interests?.length || (prior.dirty && prior.writes == null)) return;
                        const pending = mergeWrites(prior.writes, writes);
                        // Never release a dispatch lease early. A concurrent write
                        // during evaluation is carried into its next waiting state.
                        const now = yield* Clock.currentTimeMillis;
                        const activate =
                            prior.status === "waiting" &&
                            (prior.deadline === undefined || prior.deadline > now);
                        yield* tx.patch("WorkflowRun", id, [
                            ...(activate ? [{ path: ["readyAt"], value: instant(now) }] : []),
                            { path: ["dirty"], value: true },
                            { path: ["continuation"], value: resumeData({ ...prior, writes: pending }) },
                        ]);
                    })
                )
        );
    });
    const waitState = (id: string) => ({ tables, scope: JSON.stringify(["wait", partition, id]) });
    const update = (run: Run, batch?: readonly WorkItem[], evidence?: DurableResult<unknown>["commit"]) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const current = finished(run) ? yield* lockSource(tx) : undefined;
                const prior = yield* locked(tx, run.id);
                if (!prior || prior.version !== run.version || prior.status !== "running") return false;
                if (evidence && run.status === "waiting") yield* evidence;
                else if (prior.interests?.length) yield* forgetQueryState(tables, waitState(run.id).scope);
                if (batch?.length)
                    yield* tx.append(
                        "WorkflowItem",
                        batch.map((payload, index) => ({ id: itemId(run, index), payload }))
                    );
                if (prior.batch && (current || !run.batch || run.batch.index !== prior.batch.index)) {
                    const end = current ? prior.batch.count : prior.batch.index + 1;
                    for (let i = prior.batch.index; i < end; i++)
                        yield* tx.delete("WorkflowItem", itemId(prior, i));
                }
                if (current) yield* tx.put("WorkflowSource", { ...current, active: current.active - 1 });
                yield* persist(
                    tx,
                    run.status === "waiting"
                        ? { ...run, interests: prior.interests, dirty: prior.dirty, writes: prior.writes }
                        : { ...run, interests: [], dirty: false, writes: undefined }
                );
                return true;
            })
        );
    const payload = <A>(type: string, id: string) =>
        storage.read((tx) => Effect.map(tx.get(type, id), (row) => row?.payload as A | undefined));
    return {
        ready,
        partition,
        database,
        initial,
        add,
        claim,
        update,
        state,
        listen,
        waitState,
        observe,
        writes: (run: Run, claimed: QueryWrites | null) =>
            Effect.map(find(run.id), (live) =>
                live?.version === run.version && live.status === "running"
                    ? (mergeWrites(claimed, live.dirty ? (live.writes ?? null) : undefined) ?? null)
                    : null
            ),
        definition: (key: string) => payload<Definition>("WorkflowProgram", key),
        item: (run: Run, index: number) => payload<WorkItem>("WorkflowItem", itemId(run, index)),
    };
});
