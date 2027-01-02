import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { forgetQueryState, mergeWrites, type QueryWrites } from "@party-stack/ontology-backend/query";
import { eq, field, type Row } from "@party-stack/ontology-storage";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect, Clock, Context } from "effect";
import { deadlineQueue } from "./deadlines.js";
import { readAtDispatch } from "./delivery.js";
import { interestsIndex, observeInterests } from "./interests.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { Subscription } from "@party-stack/ontology-spec";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

// Each group owns one inverted-index entry, clock and IVM checkpoint. Bound
// its fanout so even a very popular condition has bounded commit work.
// The ticket is fresh per wait, independent of the mutable claim version.
const groupLimit = 128;
type Observation =
    | { kind: "watch"; key: string; ticket: string; members: number; available?: string }
    | { kind: "follow"; follows: string; key: string }
    | { kind: "matched"; key: string; at: number };
const available = field("observation", "available");
const follows = field("observation", "follows");

/** A resumable computation owns just one next delivery. Its owner row is
 * the application object. Headless deliveries can index their own handle. */
export interface Activation {
    version: number;
    readonly deadline?: number;
    interests?: string[];
    writes?: QueryWrites | null;
    observation?: Observation;
}
export interface Slot<T> extends Subscription {
    checkpoint?: T;
    version: number;
    managedAt?: number;
    interests: string[];
    pending?: QueryWrites | null;
    observation?: Observation;
    /** Invalidation queues input but cannot preempt an in-flight claim. */
    claimed: boolean;
}
interface Arm<T> {
    claimed: boolean;
    checkpoint?: T;
    fresh?: boolean;
    lease?: string;
}
export type Pending<T> = { next: Activation; options: Arm<T> } | { adopt: string };

const invalid = () =>
    new BackendError({
        operation: "subscribe",
        kind: "InvalidConfiguration",
        retryable: false,
        actionOutcome: "not-committed",
        message: "The continuation and its subscription must be committed together.",
    });

/** Index one pending delivery per subscription.
 * Invalidations never need the recipient's data. Only a transaction writing
 * the owner itself can remove or replace the corresponding handle. */
export const deliveryIndex = Effect.fnUntraced(function* <T = never>(
    owner: OwnedBackendService | undefined,
    config: {
        partition: string;
        objectType?: string;
        property?: string;
        detached?: (id: string, checkpoint: T) => Effect.Effect<void, BackendError | OntologyStorageError>;
    }
) {
    const { tables, scheduler } = yield* Runtime;
    const { partition, objectType, property } = config;
    const slots = Table.make<Slot<T>>({ name: "party-stack:subscription:once:" + partition });
    const queue = yield* deadlineQueue(slots, "subscriptions:" + partition);
    yield* tables.ensureIndex(slots, interestsIndex);
    yield* tables.ensureIndex(slots, { name: "available", field: available });
    yield* tables.ensureIndex(slots, { name: "follows", field: follows });
    const leased = field("claimed");
    yield* tables.ensureIndex(slots, { name: "claimed", field: leased });
    const manage = owner?.storage.manageSubscriptions;
    if (owner && (!manage || !objectType || !property)) return yield* invalid();
    const waitState = (id: string) => ({ tables, scope: JSON.stringify(["wait", partition, id]) });
    const path = JSON.stringify([property]);
    // Admit only to a clean, installed wait. The join writes its ticket
    // holder too, fencing a concurrent close even under snapshot isolation.
    const join = Effect.fnUntraced(function* (id: string, slot: Slot<T>, key: string) {
        const [candidate] = yield* tables.query(slots, { where: eq(available, key), limit: 1 });
        if (!candidate || candidate.key === id) return false;
        const observer = yield* tables.get(slots, candidate.key, { forUpdate: true });
        const watch = observer?.observation;
        if (
            !observer ||
            watch?.kind !== "watch" ||
            watch.available !== key ||
            observer.claimed ||
            observer.pending !== undefined ||
            (observer.managedAt !== undefined && observer.managedAt <= (yield* Clock.currentTimeMillis))
        )
            return false;
        const members = watch.members + 1;
        yield* tables.put(slots, candidate.key, {
            ...observer,
            observation: {
                ...watch,
                members,
                available: members < groupLimit ? key : undefined,
            },
        });
        yield* tables.put(slots, id, {
            ...slot,
            interests: [],
            observation: { kind: "follow", follows: watch.ticket, key },
        });
        return true;
    });

    // The match and the continuation consuming it commit together. On a
    // failed/expired observer the others must elect a new one and re-read.
    // Never forward a data row, a set of permissions or a continuation.
    const release = Effect.fnUntraced(function* (watch: Observation | undefined, matched: boolean) {
        if (watch?.kind !== "watch" || watch.members <= 1) return;
        const members = yield* tables.query(slots, { where: eq(follows, watch.ticket) });
        const changes: Row<Slot<T>>[] = [];
        const at = yield* Clock.currentTimeMillis;
        for (const { key } of members) {
            const prior = yield* tables.get(slots, key, { forUpdate: true });
            if (!prior || prior.observation?.kind !== "follow" || prior.observation.follows !== watch.ticket)
                continue;
            changes.push({
                key,
                value: {
                    ...prior,
                    observation: matched ? { kind: "matched", key: watch.key, at } : undefined,
                    pending: null,
                    managedAt: prior.claimed ? prior.managedAt : -1,
                },
            });
        }
        if (changes.length) {
            yield* tables.putMany(slots, changes);
            yield* scheduler.refresh;
        }
    });

    const lookup = (id: string, locked = false) => tables.get(slots, id, { forUpdate: locked });
    const drop = Effect.fnUntraced(function* (id: string) {
        const slot = yield* lookup(id, true);
        if (!slot) return;
        if (slot.checkpoint !== undefined && config.detached) yield* config.detached(id, slot.checkpoint);
        yield* release(slot.observation, false);
        yield* tables.delete(slots, id);
        if (slot.interests.length) yield* forgetQueryState(tables, waitState(id).scope);
        yield* scheduler.refresh;
    });
    const arm = Effect.fnUntraced(function* (
        id: string,
        next: Activation,
        { claimed, checkpoint, fresh, lease }: Arm<T>
    ) {
        const subscriptionId = lease ?? crypto.randomUUID();
        const slot: Slot<T> = {
            subscriptionId,
            checkpoint,
            version: next.version,
            managedAt: !claimed && next.writes !== undefined ? -1 : next.deadline,
            interests: next.interests ?? [],
            pending: next.writes,
            observation: next.observation,
            claimed,
        };
        if (!fresh) yield* tables.put(slots, id, slot);
        else if (!(yield* tables.insert(slots, id, slot))) return yield* invalid();
        yield* scheduler.refresh;
        return { subscriptionId };
    });
    // A name is not authority. Only the receiving action can store this
    // subscription, on the declared owner and in the issuing transaction.
    interface Permit {
        readonly id: string;
        readonly operation: string;
        readonly actionType: string;
        readonly pending: Pending<T>;
        closed?: boolean;
        issued?: string;
        committed?: boolean;
    }
    const grant = Context.Reference<Permit | undefined>(
        "@party-stack/ontology-subscriptions/Issue/" + crypto.randomUUID(),
        { defaultValue: () => undefined }
    );
    if (manage)
        yield* manage({
            issue: (operation, definition) =>
                Effect.gen(function* () {
                    const permit = yield* grant;
                    if (
                        !permit ||
                        permit.closed ||
                        permit.operation !== operation ||
                        permit.actionType !== definition ||
                        permit.issued
                    )
                        return yield* invalid();
                    const { pending } = permit;
                    const subscriptionId =
                        "adopt" in pending ? pending.adopt : (pending.options.lease ?? crypto.randomUUID());
                    permit.issued = subscriptionId;
                    return { subscriptionId };
                }),
            commit: ({ objectType: type, key: id }, handles) =>
                Effect.gen(function* () {
                    if (type !== objectType || typeof id !== "string") return yield* invalid();
                    const permit = yield* grant;
                    if (permit) {
                        const { pending, issued } = permit;
                        if (
                            permit.id !== id ||
                            permit.closed ||
                            !issued ||
                            permit.committed ||
                            handles.size !== 1 ||
                            handles.get(issued)?.path !== path
                        )
                            return yield* invalid();
                        if ("next" in pending)
                            yield* arm(id, pending.next, { ...pending.options, lease: issued });
                        else if ((yield* lookup(id, true))?.subscriptionId !== issued)
                            return yield* invalid();
                        permit.committed = true;
                        return;
                    }
                    if (handles.size) {
                        const slot = yield* lookup(id, true);
                        if (!slot || handles.size !== 1 || handles.get(slot.subscriptionId)?.path !== path)
                            return yield* invalid();
                        return;
                    }
                    yield* drop(id);
                }),
        });
    const issue = Effect.fnUntraced(function* (
        id: string,
        pending: Pending<T>,
        actionType: string,
        deliver: (actionType: string, operation: string) => Effect.Effect<void, BackendError>
    ) {
        if (!manage || (yield* transactionMode(tables)) !== "readwrite") return yield* invalid();
        const permit: Permit = { id, pending, operation: crypto.randomUUID(), actionType };
        yield* deliver(permit.actionType, permit.operation).pipe(
            Effect.provideService(grant, permit),
            Effect.ensuring(
                Effect.sync(() => {
                    permit.closed = true;
                })
            )
        );
        if (!permit.committed || !permit.issued) return yield* invalid();
        return permit.issued;
    });
    // A claim is identified by its handle, including when a deleted owner
    // reuses the same primary key and starts again at version zero.
    const holds = (slot: Slot<T> | undefined, lease: string | undefined): slot is Slot<T> =>
        slot?.claimed === true && slot.subscriptionId === lease;
    const listen = (id: string, lease: string | undefined, interests: string[], key?: string) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (!holds(slot, lease)) return;
                const prior = slot.observation;
                if (key && prior?.key === key) {
                    if (prior.kind === "matched") return prior;
                    if (prior.kind === "follow") return prior;
                }
                const keep = prior?.kind === "watch" && prior.key === key;
                if (!keep && prior) yield* release(prior, false);
                if (key && !prior && !slot.interests.length && (yield* join(id, slot, key)))
                    return { kind: "joined" } as const;
                const observation: Observation | undefined = keep
                    ? prior
                    : key
                      ? { kind: "watch", key, ticket: crypto.randomUUID(), members: 1, available: key }
                      : undefined;
                if (
                    observation !== prior ||
                    interests.length !== slot.interests.length ||
                    interests.some((k, i) => k !== slot.interests[i])
                )
                    yield* tables.put(slots, id, { ...slot, interests, observation });
                return { kind: "read" } as const;
            })
        );
    const observe = (source: OwnedBackendService) =>
        observeInterests(
            source,
            tables,
            (where) => tables.query(slots, { where }),
            (id, writes) =>
                Effect.gen(function* () {
                    const prior = yield* tables.get(slots, id, { forUpdate: true });
                    if (!prior?.interests.length || prior.pending === null) return;
                    yield* tables.put(slots, id, {
                        ...prior,
                        pending: mergeWrites(prior.pending, writes),
                        managedAt: prior.claimed ? prior.managedAt : -1,
                    });
                    if (!prior.claimed && prior.managedAt !== -1) yield* scheduler.refresh;
                })
        );
    return {
        arm,
        issue,
        // Recheck ownership after the request queues for its destination.
        check: (id: string, lease: string | undefined) =>
            Effect.gen(function* () {
                const slot = yield* readAtDispatch(tables, slots, id);
                if (!holds(slot, lease)) return yield* invalid();
            }).pipe(Effect.mapError((error) => classifyBackendFailure("storage", error))),
        renew: (id: string, lease: string | undefined, managedAt: number) =>
            Effect.gen(function* () {
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (!holds(slot, lease)) return yield* invalid();
                yield* tables.put(slots, id, { ...slot, managedAt });
                yield* scheduler.refresh;
            }),
        lookup,
        drop,
        any: Effect.map(tables.keys(slots, { limit: 1 }), (rows) => rows.length !== 0),
        entries: tables.query(slots),
        // Transfer the old private payload without changing the installed
        // handle, claim version, pending invalidations or precise deadline.
        adopt: (id: string, version: number, handle: Subscription | undefined, checkpoint: T) =>
            Effect.gen(function* () {
                const slot = yield* lookup(id, true);
                if (
                    !slot ||
                    slot.version !== version ||
                    (handle && slot.subscriptionId !== handle.subscriptionId) ||
                    slot.checkpoint !== undefined
                )
                    return yield* invalid();
                yield* tables.put(slots, id, { ...slot, checkpoint });
            }),
        // Only the small set of active leases is visited during activation.
        claims: Effect.map(tables.query(slots, { where: eq(leased, true) }), (rows) =>
            rows.map((row) => ({ id: String(row.key), version: row.value.version }))
        ),
        listen,
        release,
        observe,
        waitState,
        pending: (id: string, lease: string | undefined, claimed: QueryWrites | null) =>
            Effect.map(tables.get(slots, id), (slot) =>
                holds(slot, lease) ? (mergeWrites(claimed, slot.pending) ?? null) : null
            ).pipe(Effect.mapError((error) => classifyBackendFailure("storage", error))),
        due: Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.map(queue.due(now, 32), (rows) =>
                rows.map((r) => ({ id: String(r.key), version: r.value.version }))
            )
        ),
        activate: (
            deliver: (id: string, version: number, handle: string) => Effect.Effect<unknown, unknown>
        ) => queue.attach((id, slot) => deliver(id, slot.version, slot.subscriptionId), true),
    };
});
