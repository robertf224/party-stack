import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { forgetQueryState, mergeWrites, type QueryWrites } from "@party-stack/ontology-backend/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect, Clock, Schema } from "effect";
import { deadlineQueue } from "./deadlines.js";
import { interestsIndex, observeInterests } from "./interests.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { Subscription } from "@party-stack/ontology-spec";

/** A resumable computation owns just one next delivery. Its owner row is
 * the receipt, so there is no separate result membership or delivery log. */
export interface OneShot {
    version: number;
    readonly deadline?: number;
    interests?: string[];
    writes?: QueryWrites | null;
}
interface Slot extends Subscription {
    version: number;
    managedAt?: number;
    interests: string[];
    pending?: QueryWrites | null;
    /** Invalidation queues input but cannot preempt an in-flight claim. */
    claimed: boolean;
}
const keyOf = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])));
const invalid = () =>
    new BackendError({
        operation: "subscribe",
        kind: "InvalidConfiguration",
        retryable: false,
        actionOutcome: "not-committed",
        message: "The continuation and its subscription must be committed together.",
    });

/** Trusted, single-field counterpart of manageSubscriptions. A capability
 * can be replaced or deleted only in its owner's write transaction. A
 * source writer never takes a lock on the continuation or decodes its data. */
export const oneShots = Effect.fnUntraced(function* (
    owner: OwnedBackendService,
    config: { partition: string; objectType: string; property: string }
) {
    const { tables, scheduler } = yield* Runtime;
    const { partition, objectType, property } = config;
    const slots = Table.make<Slot>({ name: "party-stack:subscription:once:" + partition });
    const queue = yield* deadlineQueue(slots, "subscriptions:" + partition);
    yield* tables.ensureIndex(slots, interestsIndex);
    const manage = owner.storage.manageSubscriptions;
    if (!manage) return yield* invalid();
    const waitState = (id: string) => ({ tables, scope: JSON.stringify(["wait", partition, id]) });
    const path = JSON.stringify([property]);
    yield* manage({
        project: () => Effect.fail(invalid()),
        commit: (object, handles) =>
            Effect.gen(function* () {
                const [type, id] = yield* keyOf(object).pipe(Effect.mapError(invalid));
                if (type !== objectType) return yield* invalid();
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (handles.size) {
                    if (!slot || handles.size !== 1 || handles.get(slot.subscriptionId)?.path !== path)
                        return yield* invalid();
                    return;
                }
                if (!slot) return;
                yield* tables.delete(slots, id);
                if (slot.interests.length) yield* forgetQueryState(tables, waitState(id).scope);
                yield* scheduler.refresh;
            }),
    });
    const arm = Effect.fnUntraced(function* (id: string, next: OneShot, claimed: boolean) {
        const subscriptionId = crypto.randomUUID();
        yield* tables.put(slots, id, {
            subscriptionId,
            version: next.version,
            managedAt: !claimed && next.writes !== undefined ? -1 : next.deadline,
            interests: next.interests ?? [],
            pending: next.writes,
            claimed,
        });
        yield* scheduler.refresh;
        return { subscriptionId };
    });
    const read = Effect.fnUntraced(function* (
        id: string,
        handle: Subscription,
        version: number,
        locked: boolean
    ) {
        const slot = yield* tables
            .get(slots, id, { forUpdate: locked })
            .pipe(Effect.mapError((error) => classifyBackendFailure("storage", error)));
        if (slot?.subscriptionId !== handle.subscriptionId || slot.version !== version)
            return yield* invalid();
        return {
            version: slot.version,
            deadline: slot.managedAt === undefined ? undefined : Math.max(0, slot.managedAt),
            interests: slot.interests,
            writes: slot.pending,
        };
    });
    const listen = (id: string, version: number, interests: string[]) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const slot = yield* tables.get(slots, id, { forUpdate: true });
                if (!slot?.claimed || slot.version !== version) return false;
                if (
                    interests.length !== slot.interests.length ||
                    interests.some((k, i) => k !== slot.interests[i])
                )
                    yield* tables.put(slots, id, { ...slot, interests });
                return true;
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
        read,
        listen,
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
        activate: (run: (item: { id: string; version: number }) => Effect.Effect<unknown, unknown>) =>
            queue.attach((id, signal) => run({ id, version: signal.version }), true),
    };
});
