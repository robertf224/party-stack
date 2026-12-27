import {
    makeOwnedBackend,
    type OwnedReadTransaction,
    type OwnedStorageTransaction,
} from "@party-stack/ontology-backend/owned";
import { and, exists, gt, gte, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { fingerprint } from "./identity.js";
import { ownedQuery } from "./owned.js";
import { executionOntology, type Execution, type Submission, type Source } from "./workflowOntology.js";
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
    submission: Submission & { steps: number; created: number };
    attempts?: number;
    input: string;
    values: Values;
    version: number;
    started?: number;
    observed?: number;
    batch?: { index: number; count: number };
    /** Saved before crossing the action boundary. A crash leaves it in place. */
    dispatch?: { id: string; signature: string; at: number; windowMs: number };
}
export interface WorkItem {
    key: string;
    parameters: Values;
}
export interface Definition {
    contract: string;
    program: WorkflowProgram;
}
const expose = (run: Run): WorkflowState => {
    const {
        submission: _submission,
        attempts: _attempts,
        input: _,
        values: _v,
        version: _i,
        started: _s,
        observed: _o,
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
type Continuation = Pick<Run, "attempt" | "values" | "started" | "dispatch" | "batch" | "result">;
const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);
const finished = (run: Run) =>
    run.status === "completed" || run.status === "failed" || run.status === "uncertain";
function encode(run: Run, runAs: string, ms: number): Execution {
    const { submission, deadline, status } = run;
    const updatedAt = instant(ms);
    const done = finished(run);
    const continuation: Continuation = done
        ? { attempt: run.attempt, values: {}, result: run.result }
        : {
              attempt: run.attempt,
              values: run.values,
              started: run.started,
              dispatch: run.dispatch,
              batch: run.batch,
          };
    return {
        id: run.id,
        action: submission.action,
        runAs,
        status,
        ...(submission.requestedBy !== undefined && { requestedBy: submission.requestedBy }),
        step: run.step,
        steps: submission.steps,
        attempts: run.attempts ?? 0,
        createdAt: instant(submission.created),
        updatedAt,
        ...(done && { finishedAt: updatedAt }),
        ...(run.failure && { failure: run.failure }),
        ...(!done && deadline !== undefined && { dueAt: instant(deadline) }),
        ...(!done &&
            status !== "running" &&
            status !== "pending" &&
            deadline !== undefined && { wakeAt: instant(deadline) }),
        ...(!done && run.observed !== undefined && { observed: run.observed }),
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
        ...(row.dueAt && { deadline: row.dueAt.epochMilliseconds }),
        ...(row.observed !== undefined && { observed: row.observed }),
    };
}
const readRun = (tx: OwnedReadTransaction, id: string) =>
    Effect.map(tx.get("WorkflowRun", id), (row) => row && decode(row as Execution));
const readSource = (tx: OwnedReadTransaction) =>
    Effect.map(tx.get("WorkflowSource", "domain"), (value) => value as Source | undefined);
const lockSource = (tx: OwnedStorageTransaction) =>
    Effect.map(
        tx.get("WorkflowSource", "domain", { forUpdate: true }),
        (s) => (s as Source | undefined) ?? { id: "domain", epoch: 0, active: 0 }
    );

// Ordered windows bound both the result and the automation's membership
// regardless of the number of sleeping runs. A timed wait can be in both.
const { from } = queryBuilder<typeof executionOntology.Type>();
const runs = from({ r: "WorkflowRun" });
const clock = runs
    .where(({ r }) => lte(r.dueAt, now()))
    .orderBy(({ r }) => r.dueAt)
    .limit(32)
    .select(({ r }) => ({ id: r.id, version: r.version }));
const dirty = runs
    .where(({ r }) =>
        and(
            gte(r.observed, 0),
            exists(from({ s: "WorkflowSource" }).where(({ s }) => gt(s.epoch, r.observed)))
        )
    )
    .orderBy(({ r }) => r.observed)
    .limit(32)
    .select(({ r }) => ({ id: r.id, version: r.version }));

export type WorkflowStore = Effect.Success<ReturnType<typeof workflowStore>>;
export const workflowStore = Effect.fn("Workflow.store")(function* (scope: string, runAs: string) {
    const { tables, namespace, owner } = yield* Runtime;
    const partition = fingerprint([owner, namespace, scope]);
    // A lease and its checkpoint must commit before the first external call.
    // Claim returns only the epoch, never input or results in an action receipt.
    const database = yield* makeOwnedBackend({
        namespace: "workflow-" + partition,
        ir: executionOntology,
        history: { maxCommits: 0 },
        mutators: {
            claim: (tx, request) =>
                Effect.gen(function* () {
                    const { id, version } = request.parameters as { id: string; version: number };
                    const epoch = (yield* readSource(tx))?.epoch ?? 0;
                    const prior = yield* readRun(tx, id);
                    if (!prior || prior.version !== version) return -1;
                    const ms = yield* Clock.currentTimeMillis;
                    if (!(
                        (prior.deadline !== undefined && prior.deadline <= ms) ||
                        (prior.observed !== undefined && prior.observed < epoch)
                    ))
                        return -1;
                    const run: Run = {
                        ...prior,
                        status: "running",
                        version: prior.version + 1,
                        deadline: ms + 60_000,
                        observed: undefined,
                        started: prior.started ?? ms,
                    };
                    yield* tx.put("WorkflowRun", encode(run, runAs, ms));
                    return epoch;
                }),
        },
    });
    const { storage } = database;
    const ready = ownedQuery(database, { clock, dirty }, ({ clock, dirty }) => {
        // Give both time and data a chance to advance in each bounded pass.
        // A timeout and a corresponding write can wake the same wait.
        const byId = new Map<string, (typeof clock)[number]>();
        for (let i = 0; i < Math.max(clock.length, dirty.length); i++) {
            const timer = clock[i],
                change = dirty[i];
            if (timer) byId.set(timer.id, timer);
            if (change) byId.set(change.id, change);
        }
        return [...byId.values()];
    });
    const initial = yield* storage.read(readSource);
    const find = (id: string) => storage.read((tx) => readRun(tx, id));
    const state = (id: string) => Effect.map(find(id), (run) => run && expose(run));
    const persist = (tx: OwnedStorageTransaction, run: Run) =>
        Effect.flatMap(Clock.currentTimeMillis, (ms) => tx.put("WorkflowRun", encode(run, runAs, ms)));
    const add = Effect.fnUntraced(function* (
        program: string,
        definition: Definition,
        id: string,
        input: string,
        values: Values,
        submission?: Submission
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
                    submission: {
                        action: "workflow",
                        ...submission,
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
    // The observation epoch is read when claiming the step, before its
    // wait query. A write racing the query leaves the row in 'dirty'.
    const bump = Effect.fnUntraced(function* (tx: OwnedStorageTransaction) {
        const current = yield* lockSource(tx);
        if (current.active) yield* tx.put("WorkflowSource", { ...current, epoch: current.epoch + 1 });
    });
    const claim = Effect.fnUntraced(function* (row: { id: string; version: number }) {
        // Each attempt competes for the current revision. Replaying an old
        // successful receipt would incorrectly grant its lease twice.
        const receipt = yield* database.applyAction({
            id: crypto.randomUUID(),
            name: "claim",
            parameters: row,
        });
        const epoch = receipt.result as number;
        if (epoch < 0) return;
        const run = yield* find(row.id);
        if (run?.version === row.version + 1 && run.status === "running") return { run, epoch };
    });
    const update = (run: Run, batch?: readonly WorkItem[]) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const current = finished(run) ? yield* lockSource(tx) : undefined;
                const prior = yield* readRun(tx, run.id);
                if (!prior || prior.version !== run.version || prior.status !== "running") return false;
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
                yield* persist(tx, run);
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
        invalidate: storage.inTransaction(bump),
        reopen: Effect.gen(function* () {
            if (!initial?.active) return;
            // Leave an existing backlog alone so cold starts always make progress.
            if (
                !(yield* ownedQuery(database, dirty).read.pipe(
                    Effect.mapError((cause) => new RuntimeError({ operation: "workflow.reopen", cause }))
                )).rows.length
            )
                yield* storage.transaction(bump);
        }),
        definition: (key: string) => payload<Definition>("WorkflowProgram", key),
        item: (run: Run, index: number) => payload<WorkItem>("WorkflowItem", itemId(run, index)),
    };
});
