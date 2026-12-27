import { and, field, gte, lt } from "@party-stack/ontology-storage";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { reportProgress, type Submission, type WorkflowReporting } from "./workflowOntology.js";
import type { BackendErrorKind } from "./index.js";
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
    submission?: Submission & { steps: number; created: number };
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
interface Signal {
    active: number;
    epoch: number;
}
export interface WorkItem {
    key: string;
    parameters: Values;
}
export interface Definition {
    contract: string;
    program: WorkflowProgram;
}
const deadline = field("deadline");
const observed = field("observed");
const waiting = (epoch: number) => ({
    where: and(gte(observed, 0), lt(observed, epoch)),
    orderBy: [{ field: observed }],
    limit: 1,
});
const due = { where: gte(deadline, 0), orderBy: [{ field: deadline }], limit: 1 };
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

const signals = Table.make<Signal>({ name: "party-stack:workflow:signals" });
export const workflowSignal = (scope: string) => Effect.flatMap(Runtime, (r) => r.tables.get(signals, scope));

/** One schedule per installation. Every write of a deadline joins its Tables
 * transaction. Only compact progress is rewritten for each item of a fanout. */
export const workflowStore = Effect.fn("Workflow.store")(function* (
    scope: string,
    reporting?: WorkflowReporting
) {
    const { tables, scheduler } = yield* Runtime;
    const name = (suffix: string) => "party-stack:workflow:" + scope + ":" + suffix;

    const programs = Table.make<Definition>({ name: name("programs") });
    const runs = Table.make<Run>({ name: name("runs"), keyField: "id" });
    const items = Table.make<WorkItem>({ name: name("items") });
    yield* tables.ensureIndex(runs, { name: "deadline", field: deadline });
    yield* tables.ensureIndex(runs, { name: "observed", field: observed });
    const signal = Effect.map(
        tables.get(signals, scope, { forUpdate: true }),
        (s) => s ?? { active: 0, epoch: 0 }
    );
    const state = (id: string) => Effect.map(tables.get(runs, id), (run) => run && expose(run));
    const atomic = <A, E>(work: Effect.Effect<A, E>) =>
        Effect.flatMap(transactionMode(tables), (mode) => (mode ? work : tables.withTransaction(work)));
    const persist = Effect.fnUntraced(function* (run: Run) {
        yield* tables.put(runs, run.id, run);
        if (reporting) yield* reportProgress(reporting, run, yield* Clock.currentTimeMillis);
    });
    const add = (
        program: string,
        definition: Definition,
        id: string,
        input: string,
        values: Values,
        submission?: Submission
    ) =>
        atomic(
            Effect.gen(function* () {
                const current = yield* signal;
                const prior = yield* tables.get(runs, id, { forUpdate: true });
                if (prior) {
                    if (prior.input !== input)
                        return yield* invalid("Run id already belongs to a different input.");
                    return expose(prior);
                }
                if (!(yield* tables.get(programs, program))) yield* tables.put(programs, program, definition);
                const now = yield* Clock.currentTimeMillis;
                const run: Run = {
                    id,
                    ...(submission && {
                        submission: { ...submission, steps: definition.program.steps.length, created: now },
                    }),
                    program,
                    step: 0,
                    attempt: 0,
                    status: "pending",
                    values,
                    version: 0,
                    input,
                    deadline: now,
                };
                yield* persist(run);
                yield* tables.put(signals, scope, { ...current, active: current.active + 1 });
                yield* scheduler.refresh;
                return expose(run);
            })
        );
    // Read this epoch BEFORE reading the query. If a write arrives during
    // evaluation, even before the wait is saved, it remains due afterwards.
    const invalidate = Effect.gen(function* () {
        const current = yield* signal;
        if (!current.active) return;
        yield* tables.put(signals, scope, { active: current.active, epoch: current.epoch + 1 });
        yield* scheduler.refresh;
    });
    const next = Effect.gen(function* () {
        const current = yield* tables.get(signals, scope);
        if (!current?.active) return null;
        if (current.epoch && (yield* tables.query(runs, waiting(current.epoch))).length) return 0;
        return (yield* tables.query(runs, due))[0]?.value.deadline ?? null;
    });
    const claim = tables.withTransaction(
        Effect.gen(function* () {
            const current = yield* signal;
            if (!current.active) return;
            const now = yield* Clock.currentTimeMillis;
            const first = (yield* tables.query(runs, due))[0]?.value;
            const run =
                first?.deadline !== undefined && first.deadline <= now
                    ? first
                    : (yield* tables.query(runs, waiting(current.epoch)))[0]?.value;
            if (!run) return;
            const claimed: Run = {
                ...run,
                version: run.version + 1,
                status: "running",
                deadline: now + 60_000,
                observed: undefined,
                started: run.started ?? now,
            };
            yield* persist(claimed);
            yield* scheduler.refresh;
            return { run: claimed, epoch: current.epoch };
        })
    );
    const update = (run: Run, batch?: readonly WorkItem[]) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const finished =
                    run.status === "completed" || run.status === "failed" || run.status === "uncertain";
                const current = finished ? yield* signal : undefined;
                const prior = yield* tables.get(runs, run.id, { forUpdate: true });
                if (!prior || prior.version !== run.version) return false;
                if (batch)
                    yield* tables.putMany(
                        items,
                        batch.map((value, index) => ({ key: itemId(run, index), value }))
                    );
                if (prior.batch && (finished || !run.batch || run.batch.index !== prior.batch.index)) {
                    yield* tables.delete(items, itemId(prior, prior.batch.index));
                    if (finished && prior.batch.index + 1 < prior.batch.count) {
                        const left = Array.from(
                            { length: prior.batch.count - prior.batch.index - 1 },
                            (_, i) => itemId(prior, prior.batch!.index + i + 1)
                        );
                        if (tables.deleteMany) yield* tables.deleteMany(items, left);
                        else for (const key of left) yield* tables.delete(items, key);
                    }
                }
                if (current) {
                    yield* tables.put(signals, scope, { ...current, active: current.active - 1 });
                    // Retain the input digest for duplicate starts. Do not retain
                    // intermediate outputs or serialized parameters after completion.
                    yield* persist({
                        ...expose(run),
                        submission: run.submission,
                        attempts: run.attempts,
                        input: run.input,
                        version: run.version,
                        values: {},
                    });
                } else yield* persist(run);
                yield* scheduler.refresh;
                return true;
            })
        );
    return {
        add,
        state,
        claim,
        update,
        next,
        invalidate,
        // Do not continually start a second scan when draining waits takes
        // multiple cold alarm invocations. Work already dirtied stays due.
        reopen: tables.withTransaction(
            Effect.gen(function* () {
                const current = yield* signal;
                if (!current.active || (yield* tables.query(runs, waiting(current.epoch))).length) return;
                yield* invalidate;
            })
        ),
        definition: (key: string) => tables.get(programs, key),
        item: (run: Run, index: number) => tables.get(items, itemId(run, index)),
    };
});
