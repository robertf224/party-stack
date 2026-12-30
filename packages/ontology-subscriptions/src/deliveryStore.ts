import { type BackendError, type BackendErrorKind } from "@party-stack/ontology-backend";
import {
    deploy,
    type OwnedBackendService,
    type OwnedReadTransaction,
    type OwnedStorageTransaction,
} from "@party-stack/ontology-backend/owned";
import { forgetQueryState, type DurableResult, type QueryWrites } from "@party-stack/ontology-backend/query";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { hasOntologyStorage } from "@party-stack/ontology-storage/module";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { deliveryIndex, type Activation } from "./deliveryIndex.js";
import { fingerprint } from "./identity.js";
import {
    records,
    checkpointRelease,
    executionRelease,
    previousExecution,
    type Execution,
    type Source,
} from "./ledger.js";
import type { Dispatch } from "./delivery.js";
import type { Submission } from "./events.js";
import type { DeliveryPlan, Subscription } from "@party-stack/ontology-spec";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

type Values = Record<string, unknown>;

export interface DeliveryState {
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

export interface Run extends DeliveryState, Activation {
    submission: Submission & { steps: number; created: number; requestedBy?: string };
    /** Only the stable authenticated identity resumes a run. Kept in the
     * private continuation until completion, preserving integer ids. */
    user?: UserId;
    attempts?: number;
    input: string;
    values: Values;
    started?: number;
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
    program: DeliveryPlan<unknown>;
}
const expose = (run: Run): DeliveryState => {
    const {
        submission: _submission,
        user: _user,
        attempts: _attempts,
        input: _,
        values: _v,
        version: _i,
        started: _s,
        interests: _o,
        observation: _observation,
        writes: _writes,
        batch: _b,
        dispatch: _d,
        ...visible
    } = run;
    return visible;
};
export const invalid = (reason: string) =>
    new RuntimeError({ operation: "delivery", cause: new Error(reason) });
const itemId = (run: Run, index: number) => JSON.stringify([run.id, run.step, index]);

// Payloads belong to the interpreter. The schedule, cursor, lifecycle and
// dispatch marker are checkpointed together in the private receipt ledger.
type Continuation = Pick<Run, "user" | "attempt" | "values" | "started" | "dispatch" | "batch" | "result">;
const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);
const finished = (run: Pick<Run, "status">) =>
    run.status === "completed" || run.status === "failed" || run.status === "uncertain";
function resumeData(run: Run): Continuation {
    return finished(run)
        ? { attempt: run.attempt, values: {}, result: run.result }
        : {
              user: run.user,
              attempt: run.attempt,
              values: run.values,
              started: run.started,
              dispatch: run.dispatch,
              batch: run.batch,
          };
}
function encode(run: Run, ms: number, wake?: Subscription): Execution {
    const { submission, deadline, status } = run;
    const updatedAt = instant(ms);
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
        ...(wake && { wake }),
        ...(!done &&
            status !== "running" &&
            status !== "pending" &&
            deadline !== undefined && { wakeAt: instant(deadline) }),
        version: run.version,
        input: run.input,
        program: run.program,
        continuation,
    };
}
function decode(row: Execution, slot?: Activation): Run {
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
        ...(row.failure && { failure: row.failure as DeliveryState["failure"] }),
        ...slot,
    };
}
const readSource = (tx: OwnedReadTransaction) =>
    Effect.map(tx.get(records.source, "domain"), (value) => value as Source | undefined);
const lockSource = (tx: OwnedStorageTransaction) =>
    Effect.map(
        tx.get(records.source, "domain", { forUpdate: true }),
        (s) => (s as Source | undefined) ?? { id: "domain", active: 0, adopted: true }
    );

const address = (scope: string) =>
    Effect.map(Runtime, ({ namespace, owner, tables }) => {
        const partition = fingerprint([owner, namespace, scope]);
        return { partition, namespace: "workflow-" + partition, tables };
    });
export const installedDeliveries = (scope: string) =>
    Effect.flatMap(address(scope), ({ tables, namespace }) => hasOntologyStorage(tables, namespace));

const initialized = Table.make<boolean>({ name: "party-stack:subscription:initialized" });
export interface ContinuationOwner {
    readonly backend: OwnedBackendService;
    readonly objectType: string;
    readonly property: string;
}
export type Receive = (
    kind: "accepted" | "changed" | "batch",
    event: Readonly<Record<string, unknown>>
) => Effect.Effect<void, BackendError>;
export type Claim = { readonly run: Run; readonly claimed: QueryWrites | null };
type Resume = (claim: Claim) => Effect.Effect<unknown, BackendError | RuntimeError | OntologyStorageError>;
export type DeliveryStore = Effect.Success<ReturnType<typeof deliveryStore>>;
export const deliveryStore = Effect.fn("Delivery.store")(function* (
    scope: string,
    receive?: Receive,
    resume?: Resume,
    owner?: ContinuationOwner
) {
    const { tables, namespace, partition } = yield* address(scope);
    // Keep the execution ledger private. Its module has its own schema
    // and upgrade fence but enlists in the domain's existing transaction.
    const installation = yield* deploy(owner ? checkpointRelease : executionRelease, {
        namespace,
        adopt: [previousExecution.revision],
        history: { maxCommits: 0 },
    });
    const database = yield* installation.open;
    const { storage } = database;
    // Hosted code supplies ordinary receiver actions. The engine supplies
    // the next unforgeable subscription, never the saved inputs or grants.
    const wakes = yield* deliveryIndex(owner?.backend ?? database, {
        partition,
        objectType: owner?.objectType ?? records.receipt,
        property: owner?.property ?? "wake",
        detached: owner ? (id) => retire(id, true) : undefined,
    });
    const currentHandle = (row: Execution) =>
        owner
            ? owner.backend.storage.read((tx) =>
                  Effect.map(
                      tx.get(owner.objectType, row.id),
                      (value) => value?.[owner.property] as Subscription | undefined
                  )
              )
            : Effect.succeed(row.wake);
    const save = (tx: OwnedStorageTransaction, row: Execution) => {
        if (!owner) return tx.put(records.receipt, row);
        const { wake: _, ...checkpoint } = row;
        return tx.put(records.receipt, checkpoint);
    };
    const notify = Effect.fnUntraced(function* (kind: "accepted" | "changed", row: Execution) {
        if (receive) yield* receive(kind, row);
        if (owner && (yield* currentHandle(row))?.subscriptionId !== row.wake?.subscriptionId)
            return yield* invalid("The receiver did not store the next subscription.");
    });
    const initial = yield* storage.read(readSource);
    if (initial && !initial.adopted)
        yield* storage.transaction((tx) =>
            Effect.gen(function* () {
                const source = yield* lockSource(tx);
                if (source.adopted) return;
                for (const { value } of yield* tx.loadSubset(records.receipt, {})) {
                    const { legacySchedule: previous, ...row } = value as Execution;
                    if (!previous) continue;
                    const { writes, ...continuation } = (row.continuation ?? {}) as Continuation & {
                        writes?: QueryWrites | null;
                    };
                    const live =
                        row.status !== "completed" && row.status !== "failed" && row.status !== "uncertain";
                    const wake = live
                        ? yield* wakes.arm(
                              row.id,
                              {
                                  deadline: previous.at?.epochMilliseconds,
                                  version: row.version,
                                  interests: previous.interests,
                                  writes: previous.dirty ? (writes ?? null) : undefined,
                              },
                              row.status === "running"
                          )
                        : undefined;
                    yield* save(tx, { ...row, ...(wake && { wake }), continuation });
                }
                yield* tx.put(records.source, { ...source, adopted: true });
            })
        );
    // A previous installation can predate the private state projection.
    // Seed it exactly once from retained receipts. Taking the source lock
    // serializes admission with this first installation, including retries.
    const marker = owner ? JSON.stringify([partition, owner.objectType, owner.property]) : partition;
    if (receive && !(yield* tables.get(initialized, marker))) {
        yield* storage.transaction((tx) =>
            Effect.gen(function* () {
                yield* lockSource(tx);
                if (yield* tables.get(initialized, marker, { forUpdate: true })) return;
                if (yield* tx.get(records.source, "domain")) {
                    const projected = owner && (yield* tables.get(initialized, partition));
                    for (const { value } of yield* tx.loadSubset(records.receipt, {})) {
                        const row = value as Execution;
                        const wake =
                            owner && !finished(row) ? yield* wakes.existing(row.id, row.version) : row.wake;
                        yield* notify(projected ? "changed" : "accepted", { ...row, wake });
                    }
                }
                yield* tables.put(initialized, marker, true);
            })
        );
    }
    const retrieve = Effect.fnUntraced(function* (
        value: Record<string, unknown> | undefined,
        locked: boolean,
        expected?: string
    ) {
        if (!value) return;
        const row = value as Execution;
        const wake = finished(row) ? undefined : yield* currentHandle(row);
        if (expected !== undefined && expected !== wake?.subscriptionId) return;
        const slot = finished(row) ? undefined : yield* wakes.read(row.id, wake, row.version, locked);
        return decode(row, slot);
    });
    const readRun = (tx: OwnedReadTransaction, id: string) =>
        Effect.flatMap(tx.get(records.receipt, id), (row) => retrieve(row, false));
    const locked = (tx: OwnedStorageTransaction, id: string) =>
        Effect.flatMap(tx.get(records.receipt, id, { forUpdate: true }), (row) => retrieve(row, true));
    const find = (id: string) => storage.read((tx) => readRun(tx, id));
    const state = (id: string) => Effect.map(find(id), (run) => run && expose(run));
    const persist = Effect.fnUntraced(function* (tx: OwnedStorageTransaction, run: Run, accepted = false) {
        const wake = finished(run) ? undefined : yield* wakes.arm(run.id, run, run.status === "running");
        const record = encode(run, yield* Clock.currentTimeMillis, wake);
        yield* save(tx, record);
        yield* notify(accepted ? "accepted" : "changed", record);
    });
    const add = Effect.fnUntraced(function* (
        program: string,
        definition: Definition,
        id: string,
        input: string,
        values: Values,
        submission?: Submission,
        user?: UserId,
        at?: number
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
                const existing = yield* tx.get(records.definition, program);
                // Definitions are shared across all equal queries. Count
                // receipts rather than handles, which rotate at every step.
                if (!existing || existing.owners !== undefined)
                    yield* tx.put(records.definition, {
                        id: program,
                        payload: definition,
                        owners: Number(existing?.owners ?? 0) + 1,
                    });
                const created = yield* Clock.currentTimeMillis;
                const run: Run = {
                    id,
                    program,
                    input,
                    values,
                    deadline: at ?? created,
                    step: 0,
                    attempt: 0,
                    started:
                        definition.program.receivers[definition.program.entry]?.request.kind === "waitFor"
                            ? created
                            : undefined,
                    version: 0,
                    status: "pending",
                    user,
                    submission: {
                        action: submission?.action ?? "delivery",
                        requestedBy: user === undefined ? undefined : replicaOwner({ user }),
                        steps: Object.keys(definition.program.receivers).length,
                        created,
                    },
                };
                yield* persist(tx, run, true);
                yield* tx.put(records.source, { ...current, active: current.active + 1 });
                return expose(run);
            });
        return yield* (yield* transactionMode(tables))
            ? storage.inTransaction(write)
            : storage.transaction(write);
    });
    // Deleting the owner removes the exact same receipt and membership
    // that dispatch would claim. Join the owner's transaction, including
    // retirement initiated by the destination action itself.
    const retire = (id: string, detached = false): Effect.Effect<void, BackendError> =>
        storage.inTransaction((tx) =>
            Effect.gen(function* () {
                const current = yield* lockSource(tx);
                const row = (yield* tx.get(records.receipt, id, { forUpdate: true })) as
                    | Execution
                    | undefined;
                // A terminal receiver clears its own property. Its checkpoint
                // has already committed the outcome and released the claim.
                if (!row || (detached && finished(row))) return;
                const run = decode(row);
                if (run.batch)
                    for (let i = run.batch.index; i < run.batch.count; i++)
                        yield* tx.delete(records.item, itemId(run, i));
                yield* tx.delete(records.receipt, id);
                if (!finished(run)) yield* tx.put(records.source, { ...current, active: current.active - 1 });
                const definition = yield* tx.get(records.definition, run.program);
                if (typeof definition?.owners === "number") {
                    if (definition.owners <= 1) yield* tx.delete(records.definition, run.program);
                    else yield* tx.put(records.definition, { ...definition, owners: definition.owners - 1 });
                }
            })
        );
    // Compare the current handle under the owner lock. Heartbeats can
    // also extend a lease, so always re-read the actual due time.
    const claim = (row: { id: string; version: number }, delivery: string) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const current = yield* tx.get(records.receipt, row.id, { forUpdate: true });
                if (!delivery) return;
                const prior = yield* retrieve(current, true, delivery);
                if (!prior || prior.version !== row.version) return;
                const ms = yield* Clock.currentTimeMillis;
                if (prior.deadline === undefined || prior.deadline > ms) return;
                const run: Run = {
                    ...prior,
                    status: "running",
                    version: prior.version + 1,
                    deadline: ms + 60_000,
                    // Leave the listener installed. A writer between this claim
                    // and listen() belongs to the next pass as well.
                    writes: undefined,
                    started: prior.started ?? ms,
                };
                yield* persist(tx, run);
                // A new wait, interrupted claim or failed read re-establishes
                // evidence. A timed wake of a clean wait has no data changes.
                const claimed =
                    prior.status === "waiting" ? (prior.writes === undefined ? [] : prior.writes) : null;
                return { run, claimed };
            })
        );

    // A cold start can reclaim an interrupted read immediately, even if
    // the old worker is still alive. The version fences its future dispatch.
    // Once a marker was committed, never shorten the remote receipt lease.
    const recover = Effect.gen(function* () {
        for (const { id, version } of yield* wakes.claims) {
            yield* storage.transaction((tx) =>
                Effect.gen(function* () {
                    const prior = yield* locked(tx, id);
                    if (!prior || prior.status !== "running" || prior.version !== version || prior.dispatch)
                        return;
                    yield* persist(tx, {
                        ...prior,
                        version: version + 1,
                        status: "pending",
                        deadline: yield* Clock.currentTimeMillis,
                        writes: null,
                    });
                })
            );
        }
    });
    const { waitState, observe, due } = wakes;
    // The index is a hint. Check the exact handle, receipt version and due
    // time under the writer before resuming. A second scan will see either
    // the old, invalid handle or the already committed recovery lease.
    const deliver = Effect.fnUntraced(function* (id: string, version: number, handle: string) {
        if (!resume) return yield* invalid("The delivery scope is inactive.");
        const lease = yield* claim({ id, version }, handle);
        if (lease) yield* resume(lease);
    });
    const update = (
        run: Run,
        {
            batch,
            evidence,
            matched = false,
            commit,
        }: {
            readonly batch?: readonly WorkItem[];
            readonly evidence?: DurableResult<unknown>["commit"];
            readonly matched?: boolean;
            /** A local edit shares the receipt lock, claim and commit. */
            readonly commit?: Effect.Effect<void, BackendError>;
        } = {}
    ) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const current = finished(run) ? yield* lockSource(tx) : undefined;
                const prior = yield* locked(tx, run.id);
                if (!prior || prior.version !== run.version || prior.status !== "running") return false;
                if (commit) yield* commit;
                if (evidence && run.status === "waiting") yield* evidence;
                else if (prior.interests?.length && !current)
                    yield* forgetQueryState(tables, waitState(run.id).scope);
                if (run.status !== "waiting" && (matched || !current))
                    yield* wakes.release(prior.observation, matched);
                if (batch?.length)
                    yield* tx.append(
                        records.item,
                        batch.map((payload, index) => ({ id: itemId(run, index), payload }))
                    );
                if (prior.batch && (current || !run.batch || run.batch.index !== prior.batch.index)) {
                    const end = current ? prior.batch.count : prior.batch.index + 1;
                    for (let i = prior.batch.index; i < end; i++)
                        yield* tx.delete(records.item, itemId(prior, i));
                }
                if (current) yield* tx.put(records.source, { ...current, active: current.active - 1 });
                yield* persist(
                    tx,
                    run.status === "waiting"
                        ? {
                              ...run,
                              interests: prior.interests,
                              writes: prior.writes,
                              observation: prior.observation,
                          }
                        : { ...run, interests: [], writes: undefined, observation: undefined }
                );
                return true;
            })
        );
    // The version and marker are the only authority for accepting output.
    // Slow streams may have no output for longer than a lease. A heartbeat
    // and an output batch both fence the dispatch, but only a batch invokes
    // the private receiver. Renew at most once per half lease.
    const retain = (run: Run, batch?: { offset: number; items: readonly unknown[] }) =>
        storage.transaction((tx) =>
            Effect.gen(function* () {
                const prior = yield* locked(tx, run.id);
                if (
                    !prior ||
                    prior.version !== run.version ||
                    prior.status !== "running" ||
                    !prior.dispatch ||
                    prior.dispatch.id !== run.dispatch?.id ||
                    !receive
                )
                    return false;
                if (batch)
                    yield* receive("batch", {
                        id: run.id,
                        batchId: fingerprint([prior.dispatch.id, batch.offset]),
                        step: prior.step,
                        requestedBy: prior.submission.requestedBy,
                        ...batch,
                    });
                const now = yield* Clock.currentTimeMillis;
                if (prior.deadline === undefined || prior.deadline - now <= 30_000) {
                    // Renewal changes only the physical lease. It cannot
                    // advance the program or replace the owner's handle.
                    yield* wakes.renew(prior.id, prior.version, now + 60_000);
                }
                return true;
            })
        );
    const payload = <A>(type: string, id: string) =>
        storage.read((tx) => Effect.map(tx.get(type, id), (row) => row?.payload as A | undefined));
    return {
        due,
        check: owner ? wakes.check : undefined,
        recover,
        emit: (run: Run, offset: number, items: readonly unknown[]) => retain(run, { offset, items }),
        renew: (run: Run) => retain(run),
        deliver,
        activate: wakes.activate(deliver),
        partition,
        database,
        initial,
        add,
        retire,
        claim,
        update,
        state,
        listen: (run: Run, interests: string[], key?: string) =>
            wakes.listen(run.id, run.version, interests, key),
        waitState,
        observe,
        writes: (run: Run, claimed: QueryWrites | null) => wakes.pending(run.id, run.version, claimed),
        definition: (key: string) => payload<Definition>(records.definition, key),
        item: (run: Run, index: number) => payload<WorkItem>(records.item, itemId(run, index)),
    };
});
