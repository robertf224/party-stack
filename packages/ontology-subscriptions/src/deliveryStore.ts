import {
    classifyBackendFailure,
    type BackendError,
    type BackendErrorKind,
} from "@party-stack/ontology-backend";
import { forgetQueryState, type DurableResult, type QueryWrites } from "@party-stack/ontology-backend/query";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { hasOntologyStorage } from "@party-stack/ontology-storage/module";
import { Table, beforeCommit, transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { deliveryIndex, type Activation, type Pending, type Slot } from "./deliveryIndex.js";
import { fingerprint } from "./identity.js";
import { drainLedger } from "./ledger.js";
import type { Dispatch } from "./delivery.js";
import type { Submission } from "./events.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { SubscriptionBindings, Subscription } from "@party-stack/ontology-spec";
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
    /** Frozen rows stay in the item table. Retain only the active key
     * and captures for each enclosing selection in the claim. */
    selections?: readonly SelectionCursor[];
    /** Saved before crossing the action boundary. A crash leaves it in place. */
    dispatch?: Dispatch;
    /** Handle of this particular claim. Never reused by a replacement owner. */
    lease?: string;
}
export interface SelectionCursor {
    readonly slot: number;
    readonly key: string;
    readonly index: number;
    readonly count: number;
    readonly captures: Values;
    readonly input: string;
    readonly item: number;
    /** The join is an already addressed delivery, independent of its
     * parent definition. Each row receives the same immutable captures. */
    readonly after: { next: number; result?: Values };
}
export interface WorkItem {
    key: string;
    parameters: Values;
}
export interface Definition {
    functions?: Readonly<Record<string, string>>;
    contract: string;
    program: SubscriptionBindings;
}
type Progress = Pick<
    Run,
    "submission" | "attempts" | "step" | "status" | "failure" | "deadline" | "id" | "result"
>;
const finished = (run: Pick<Run, "status">) =>
    run.status === "completed" || run.status === "failed" || run.status === "uncertain";
// The scheduled row is the only copy of the private continuation. Its
// payload is discarded when the application's handle leaves its owner.
type Checkpoint = Omit<Run, keyof Activation | "id" | "lease"> & { updated: number };
function checkpoint(run: Run, updated: number): Checkpoint {
    const {
        id: _,
        lease: _lease,
        version: _version,
        interests: _interests,
        writes: _writes,
        deadline: _deadline,
        observation: _observation,
        ...data
    } = run;
    return { ...data, updated };
}
function restore(id: string, slot: Slot<Checkpoint>): Run {
    const { updated: _, ...data } = slot.checkpoint!;
    return {
        id,
        ...data,
        version: slot.version,
        lease: slot.claimed ? slot.subscriptionId : undefined,
        deadline: slot.managedAt === undefined ? undefined : Math.max(0, slot.managedAt),
        interests: slot.interests,
        writes: slot.pending,
        observation: slot.observation,
    };
}
// Enumerate the two public projections. New interpreter metadata must
// never leak into a receipt or become a receiver action argument.
function expose(run: Run): DeliveryState {
    const { id, program, step, status, attempt, result, failure, deadline } = run;
    return {
        id,
        program,
        step,
        status,
        attempt,
        ...(result !== undefined && { result }),
        ...(failure && { failure }),
        ...(!finished(run) && deadline !== undefined && { deadline }),
    };
}
const instant = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);
function progress(run: Progress, ms: number) {
    const { submission, deadline, status } = run;
    const updatedAt = instant(ms);
    const done = finished(run);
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
        ...(!done &&
            status !== "running" &&
            status !== "pending" &&
            deadline !== undefined && { wakeAt: instant(deadline) }),
    };
}
export const invalid = (reason: string) =>
    new RuntimeError({ operation: "delivery", cause: new Error(reason) });
const itemId = (run: Pick<Run, "id" | "step">, index: number) => JSON.stringify([run.id, run.step, index]);
const address = (scope: string) =>
    Effect.map(Runtime, ({ namespace, owner, tables }) => {
        const partition = fingerprint([owner, namespace, scope]);
        return { partition, namespace: "workflow-" + partition, tables };
    });
const queues = Table.make<boolean>({ name: "party-stack:subscription:queues" });
export const installedDeliveries = (scope: string) =>
    Effect.flatMap(address(scope), ({ tables, partition, namespace }) =>
        Effect.flatMap(tables.get(queues, partition), (ready) =>
            ready ? Effect.succeed(true) : hasOntologyStorage(tables, namespace)
        )
    );
const initialized = Table.make<boolean>({ name: "party-stack:subscription:initialized" });
export interface ContinuationOwner {
    readonly backend: OwnedBackendService;
    readonly objectType: string;
    readonly property: string;
}
export type Receive = (
    kind: "accepted" | "changed" | "completed" | "batch",
    event: Readonly<Record<string, unknown>>,
    operationId?: string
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
    // Identical immutable programs are retained only by live subscriptions.
    const plans = Table.make<{ definition: Definition; owners: number }>({
        name: "party-stack:subscription:plans:" + partition,
    });
    const items = Table.make<WorkItem>({ name: "party-stack:subscription:items:" + partition });
    // Only headless deliveries need a result receipt. An object-owned run
    // has its own history and its own retention policy.
    type Receipt = {
        input: string;
        state: DeliveryState;
        submission: Run["submission"];
        attempts?: number;
        updated: number;
    };
    const receipts = Table.make<Receipt>({ name: "party-stack:subscription:results:" + partition });
    const keepPlan = Effect.fnUntraced(function* (key: string, definition: Definition) {
        const existing = yield* tables.get(plans, key, { forUpdate: true });
        if (existing) yield* tables.put(plans, key, { ...existing, owners: existing.owners + 1 });
        else if (!(yield* tables.insert(plans, key, { definition, owners: 1 })))
            return yield* invalid("The program was installed concurrently.");
    });
    const detached = Effect.fnUntraced(function* (id: string, data: Checkpoint) {
        if (data.batch)
            for (let i = data.batch.index; i < data.batch.count; i++)
                yield* tables.delete(items, itemId({ id, step: data.step }, i));
        for (const { slot, index, count } of data.selections ?? [])
            for (let i = index; i < count; i++) yield* tables.delete(items, itemId({ id, step: slot }, i));
        const current = yield* tables.get(plans, data.program, { forUpdate: true });
        if (!current) return;
        if (current.owners <= 1) yield* tables.delete(plans, data.program);
        else yield* tables.put(plans, data.program, { ...current, owners: current.owners - 1 });
    });
    const wakes = yield* deliveryIndex<Checkpoint>(owner?.backend, {
        partition,
        objectType: owner?.objectType,
        property: owner?.property,
        detached,
    });
    const currentHandle = (id: string, owner: ContinuationOwner) =>
        owner.backend.storage.read((tx) =>
            Effect.map(
                tx.get(owner.objectType, id),
                (value) => (value?.[owner.property] as Subscription | undefined)?.subscriptionId
            )
        );
    const notify = Effect.fnUntraced(function* (
        kind: "accepted" | "changed",
        run: Progress,
        updated: number,
        pending?: Pending<Checkpoint>
    ) {
        if (owner && !receive) return yield* invalid("A subscription owner needs a receiving action.");
        if (!receive) return;
        const event = progress(run, updated);
        if (owner && pending)
            return yield* wakes.issue(run.id, pending, (resumeToken, operation) =>
                receive(kind, { ...event, resumeToken }, operation)
            );
        yield* receive(kind, event);
        // Progress clears the handle. The optional completion action persists
        // only the explicit output, before the same owner transaction commits.
        if (owner && run.status === "completed" && run.result !== undefined)
            yield* receive("completed", { ...event, result: run.result });
        if (owner && (yield* wakes.lookup(run.id)))
            return yield* invalid("The receiver did not retire the subscription.");
    });
    const result = (run: Run, updated: number) =>
        tables.put(receipts, run.id, {
            input: run.input,
            state: expose(run),
            submission: run.submission,
            attempts: run.attempts,
            updated,
        });
    const marker = owner ? JSON.stringify([partition, owner.objectType, owner.property]) : partition;
    if (!(yield* tables.get(queues, partition)) || (receive && !(yield* tables.get(initialized, marker)))) {
        yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                if (!(yield* tx.get(queues, partition, { forUpdate: true }))) {
                    if (yield* hasOntologyStorage(tables, namespace)) {
                        const transferred = owner && (yield* tx.get(initialized, marker));
                        yield* drainLedger(
                            tables,
                            tx,
                            namespace,
                            Effect.fnUntraced(function* ({ run, definition, updated, embedded, handle }) {
                                if (finished(run)) {
                                    if (!transferred) yield* result(run, updated);
                                    return;
                                }
                                if (definition) yield* keepPlan(run.program, definition);
                                const payload = checkpoint(run, updated);
                                if (embedded)
                                    yield* wakes.arm(run.id, run, {
                                        claimed: run.status === "running",
                                        checkpoint: payload,
                                        fresh: true,
                                    });
                                else yield* wakes.adopt(run.id, run.version, handle, payload);
                            }),
                            (id, payload) => tx.put(items, id, payload)
                        );
                    }
                    yield* tx.put(queues, partition, true);
                }
                // A client upgrading to object ownership receives the existing
                // handle, preserving the exact alarm and any accumulated writes.
                if (receive && !(yield* tx.get(initialized, marker, { forUpdate: true }))) {
                    const kind = owner && (yield* tx.get(initialized, partition)) ? "changed" : "accepted";
                    for (const { key, value } of yield* wakes.entries)
                        yield* notify(kind, restore(String(key), value), value.checkpoint!.updated, {
                            adopt: value.subscriptionId,
                        });
                    for (const { key, value } of yield* tx.query(receipts)) {
                        yield* notify(
                            kind,
                            { ...value.state, submission: value.submission, attempts: value.attempts },
                            value.updated
                        );
                        if (owner) yield* tx.delete(receipts, key);
                    }
                    yield* tx.put(initialized, marker, true);
                }
            })
        );
    }
    const current = Effect.fnUntraced(function* (id: string, locked = false, expected?: string) {
        const slot = yield* wakes.lookup(id, locked);
        if (!slot || (expected !== undefined && slot.subscriptionId !== expected)) return;
        if (!slot.checkpoint || (owner && (yield* currentHandle(id, owner)) !== slot.subscriptionId))
            return yield* invalid("The owner no longer holds this subscription.");
        return restore(id, slot);
    });
    const state = (id: string) =>
        tables
            .withReadTransaction(
                Effect.gen(function* () {
                    const run = yield* current(id);
                    return run ? expose(run) : (yield* tables.get(receipts, id))?.state;
                })
            )
            .pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
    const persist = Effect.fnUntraced(function* (run: Run, accepted = false) {
        const now = yield* Clock.currentTimeMillis;
        if (finished(run)) {
            // The receiver clears the property, which retires the queue
            // entry, its program, and any remaining batch in this transaction.
            if (!owner) {
                yield* wakes.drop(run.id);
                yield* result(run, now);
            }
            yield* notify("changed", run, now);
            return;
        }
        const kind = accepted ? "accepted" : "changed";
        const running = run.status === "running";
        const options = {
            claimed: running,
            checkpoint: checkpoint(run, now),
            fresh: accepted,
            lease: running ? run.lease : undefined,
        };
        // With an owner, the action must execute subscribe() and save the
        // result. The queue alone owns a headless delivery.
        if (owner) return yield* notify(kind, run, now, { next: run, options });
        const next = yield* wakes.arm(run.id, run, options);
        yield* notify(kind, run, now);
        return next.subscriptionId;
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
        const write = Effect.gen(function* () {
            const existing = yield* current(id, true);
            const prior = existing
                ? { input: existing.input, state: expose(existing) }
                : yield* tables.get(receipts, id, { forUpdate: true });
            if (prior) {
                if (prior.input !== input)
                    return yield* invalid("Run id already belongs to a different input.");
                return prior.state;
            }
            yield* keepPlan(program, definition);
            const created = yield* Clock.currentTimeMillis;
            const run: Run = {
                id,
                program,
                input,
                values,
                deadline: at ?? created,
                step: 0,
                attempt: 0,
                started: definition.program.bindings[0]?.request.kind === "waitFor" ? created : undefined,
                version: 0,
                status: "pending",
                user,
                submission: {
                    action: submission?.action ?? "delivery",
                    requestedBy: user === undefined ? undefined : replicaOwner({ user }),
                    steps: definition.program.bindings.length,
                    created,
                },
            };
            yield* persist(run, true);
            return expose(run);
        });
        if (!(yield* transactionMode(tables))) return yield* tables.withTransaction(write);
        return yield* write.pipe(
            Effect.onError(() => beforeCommit(tables, Effect.fail("Subscription admission failed.")))
        );
    });
    // An ordinary once subscription has its own registration. The caller
    // removes it and its pending or completed delivery together.
    const retire = (id: string) =>
        Effect.gen(function* () {
            yield* wakes.drop(id);
            yield* tables.delete(receipts, id);
        }).pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
    // Compare the current handle under the owner lock. Heartbeats can
    // also extend a lease, so always re-read the actual due time.
    const claim = (row: { id: string; version: number }, delivery: string) =>
        tables.withTransaction(
            Effect.gen(function* () {
                if (!delivery) return;
                const prior = yield* current(row.id, true, delivery);
                if (!prior || prior.version !== row.version) return;
                const ms = yield* Clock.currentTimeMillis;
                if (prior.deadline === undefined || prior.deadline > ms) return;
                const run: Run = {
                    ...prior,
                    status: "running",
                    lease: undefined,
                    version: prior.version + 1,
                    deadline: ms + 60_000,
                    // Leave the listener installed. A writer between this claim
                    // and listen() belongs to the next pass as well.
                    writes: undefined,
                    started: prior.started ?? ms,
                };
                // Claiming an unclaimed subscription is queue bookkeeping.
                // Keep its handle and bump the version in this transaction.
                // Publishing "running" is meaningful at dispatch, when there
                // is an actual attempt. An expired lease must instead replace
                // the handle, fencing the previous worker before any I/O.
                const lease = prior.lease
                    ? yield* persist(run)
                    : (yield* wakes.arm(run.id, run, {
                          claimed: true,
                          checkpoint: checkpoint(run, ms),
                          lease: delivery,
                      })).subscriptionId;
                // A new wait, interrupted claim or failed read re-establishes
                // evidence. A timed wake of a clean wait has no data changes.
                const claimed =
                    prior.status === "waiting" ? (prior.writes === undefined ? [] : prior.writes) : null;
                return { run: { ...run, lease }, claimed };
            })
        );

    // A cold start can reclaim an interrupted read immediately, even if
    // the old worker is still alive. The version fences its future dispatch.
    // Once a marker was committed, never shorten the remote receipt lease.
    const recover = Effect.gen(function* () {
        for (const { id, version } of yield* wakes.claims) {
            yield* tables.withTransaction(
                Effect.gen(function* () {
                    const prior = yield* current(id, true);
                    if (!prior || prior.status !== "running" || prior.version !== version || prior.dispatch)
                        return;
                    yield* persist({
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
    // Resolve a private receipt under the same fence as the edit that consumes it.
    const withClaim = <E, R>(run: Run, apply: (prior: Run) => Effect.Effect<boolean, E, R>) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const live = yield* current(run.id, true, run.lease);
                if (!run.lease || !live || live.version !== run.version || live.status !== "running")
                    return false;
                return yield* apply(live);
            })
        );
    const commitClaim = (
        prior: Run,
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
        Effect.gen(function* () {
            const terminal = finished(run);
            if (commit) {
                yield* commit;
                // An action can remove its own subscription.
                if ((yield* wakes.lookup(run.id))?.subscriptionId !== run.lease) return true;
            }
            if (evidence && run.status === "waiting") yield* evidence;
            else if (prior.interests?.length && !terminal)
                yield* forgetQueryState(tables, waitState(run.id).scope);
            if (run.status !== "waiting" && (!terminal || matched))
                yield* wakes.release(prior.observation, matched);
            if (batch?.length)
                yield* tables.putMany(
                    items,
                    batch.map((value, index) => ({ key: itemId(prior, index), value }))
                );
            if (!terminal)
                for (const { slot, index } of prior.selections ?? [])
                    if (!run.selections?.some((c) => c.slot === slot && c.index === index))
                        yield* tables.delete(items, itemId({ id: run.id, step: slot }, index));
            if (
                !terminal &&
                prior.batch &&
                !run.selections?.some((c) => c.slot === prior.step && c.index === prior.batch?.index)
            )
                yield* tables.delete(items, itemId(prior, prior.batch.index));
            yield* persist(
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
        });
    const update = (run: Run, options?: Parameters<typeof commitClaim>[2]) =>
        withClaim(run, (prior) => commitClaim(prior, run, options));
    // Only the current claim with the saved marker can accept output.
    // Slow streams may have no output for longer than a lease. A heartbeat
    // and an output batch both fence the dispatch, but only a batch invokes
    // the private receiver. Renew at most once per half lease.
    const retain = (run: Run, batch?: { offset: number; items: readonly unknown[] }) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const prior = yield* current(run.id, true, run.lease);
                if (
                    !run.lease ||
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
                    yield* wakes.renew(prior.id, prior.lease, now + 60_000);
                }
                return true;
            })
        );
    return {
        due,
        check: owner ? wakes.check : undefined,
        recover,
        emit: (run: Run, offset: number, items: readonly unknown[]) => retain(run, { offset, items }),
        renew: (run: Run) => retain(run),
        deliver,
        activate: wakes.activate(deliver),
        partition,
        lookup: wakes.lookup,
        hasPending: yield* wakes.any,
        add,
        retire,
        claim,
        update,
        withClaim,
        commitClaim,
        state,
        listen: (run: Run, interests: string[], key?: string) =>
            wakes.listen(run.id, run.lease, interests, key),
        waitState,
        observe,
        writes: (run: Run, claimed: QueryWrites | null) => wakes.pending(run.id, run.lease, claimed),
        definition: (key: string) => Effect.map(tables.get(plans, key), (row) => row?.definition),
        item: (run: Pick<Run, "id" | "step">, index: number) => tables.get(items, itemId(run, index)),
    };
});
