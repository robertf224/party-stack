import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { forgetQueryState, mergeWrites, type QueryWrites } from "@party-stack/ontology-backend/query";
import { eq, field, type Row } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect, Clock } from "effect";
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
 * either the application object or, for headless work, the receipt. */
export interface Activation {
    version: number;
    readonly deadline?: number;
    interests?: string[];
    writes?: QueryWrites | null;
    observation?: Observation;
}
interface Slot extends Subscription {
    version: number;
    managedAt?: number;
    interests: string[];
    pending?: QueryWrites | null;
    observation?: Observation;
    /** Invalidation queues input but cannot preempt an in-flight claim. */
    claimed: boolean;
}
const invalid = () =>
    new BackendError({
        operation: "subscribe",
        kind: "InvalidConfiguration",
        retryable: false,
        actionOutcome: "not-committed",
        message: "The continuation and its subscription must be committed together.",
    });

/** Index the next activation of a single delivery or a longer program.
 * Invalidations never need the recipient's data. Only a transaction writing
 * the owner itself can remove or replace the corresponding handle. */
export const deliveryIndex = Effect.fnUntraced(function* (
    owner: OwnedBackendService,
    config: {
        partition: string;
        objectType: string;
        property: string;
        detached?: (id: string) => Effect.Effect<void, BackendError | OntologyStorageError>;
    }
) {
    const { tables, scheduler } = yield* Runtime;
    const { partition, objectType, property } = config;
    const slots = Table.make<Slot>({ name: "party-stack:subscription:once:" + partition });
    const queue = yield* deadlineQueue(slots, "subscriptions:" + partition);
    yield* tables.ensureIndex(slots, interestsIndex);
    yield* tables.ensureIndex(slots, { name: "available", field: available });
    yield* tables.ensureIndex(slots, { name: "follows", field: follows });
    const leased = field("claimed");
    yield* tables.ensureIndex(slots, { name: "claimed", field: leased });
    const manage = owner.storage.manageSubscriptions;
    if (!manage) return yield* invalid();
    const waitState = (id: string) => ({ tables, scope: JSON.stringify(["wait", partition, id]) });
    const path = JSON.stringify([property]);
    // Admit only to a clean, installed wait. The join writes its ticket
    // holder too, fencing a concurrent close even under snapshot isolation.
    const join = Effect.fnUntraced(function* (id: string, slot: Slot, key: string) {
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
        const changes: Row<Slot>[] = [];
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

    yield* manage({
        project: () => Effect.fail(invalid()),
        commit: ({ objectType: type, key: id }, handles) =>
            Effect.gen(function* () {
                if (type !== objectType || typeof id !== "string") return yield* invalid();
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (handles.size) {
                    if (!slot || handles.size !== 1 || handles.get(slot.subscriptionId)?.path !== path)
                        return yield* invalid();
                    return;
                }
                if (!slot) return;
                if (config.detached) yield* config.detached(id);
                yield* release(slot.observation, false);
                yield* tables.delete(slots, id);
                if (slot.interests.length) yield* forgetQueryState(tables, waitState(id).scope);
                yield* scheduler.refresh;
            }),
    });
    const arm = Effect.fnUntraced(function* (id: string, next: Activation, claimed: boolean) {
        const subscriptionId = crypto.randomUUID();
        yield* tables.put(slots, id, {
            subscriptionId,
            version: next.version,
            managedAt: !claimed && next.writes !== undefined ? -1 : next.deadline,
            interests: next.interests ?? [],
            pending: next.writes,
            observation: next.observation,
            claimed,
        });
        yield* scheduler.refresh;
        return { subscriptionId };
    });
    const read = Effect.fnUntraced(function* (
        id: string,
        handle: Subscription | undefined,
        version: number,
        locked: boolean
    ) {
        const slot = yield* tables
            .get(slots, id, { forUpdate: locked })
            .pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
        if (!handle || slot?.subscriptionId !== handle.subscriptionId || slot.version !== version)
            return yield* invalid();
        return {
            version: slot.version,
            deadline: slot.managedAt === undefined ? undefined : Math.max(0, slot.managedAt),
            interests: slot.interests,
            writes: slot.pending,
            observation: slot.observation,
        };
    });
    const listen = (id: string, version: number, interests: string[], key?: string) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (!slot?.claimed || slot.version !== version) return;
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
        // Recheck ownership after the request queues for its destination.
        check: (id: string, version: number) =>
            Effect.gen(function* () {
                const slot = yield* readAtDispatch(tables, slots, id);
                if (!slot?.claimed || slot.version !== version) return yield* invalid();
            }).pipe(Effect.mapError((error) => classifyBackendFailure("storage", error))),
        renew: (id: string, version: number, managedAt: number) =>
            Effect.gen(function* () {
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (!slot?.claimed || slot.version !== version) return yield* invalid();
                yield* tables.put(slots, id, { ...slot, managedAt });
                yield* scheduler.refresh;
            }),
        // Recover the already indexed handle when transferring a receipt
        // into an application's own subscription property during an upgrade.
        existing: (id: string, version: number) =>
            Effect.flatMap(tables.get(slots, id), (slot) =>
                slot?.version === version
                    ? Effect.succeed({ subscriptionId: slot.subscriptionId })
                    : Effect.fail(invalid())
            ),
        // Only the small set of active leases is visited during activation.
        claims: Effect.map(tables.query(slots, { where: eq(leased, true) }), (rows) =>
            rows.map((row) => ({ id: String(row.key), version: row.value.version }))
        ),
        read,
        listen,
        release,
        observe,
        waitState,
        pending: (id: string, version: number, claimed: QueryWrites | null) =>
            Effect.map(tables.get(slots, id), (slot) =>
                slot?.claimed && slot.version === version
                    ? (mergeWrites(claimed, slot.pending) ?? null)
                    : null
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
