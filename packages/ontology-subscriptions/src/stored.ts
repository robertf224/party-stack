import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import {
    subscriptionFields,
    maintainAuthorizedQuery,
    type SubscriptionWriter,
    type OwnedBackendService,
} from "@party-stack/ontology-backend/owned";
import { CurrentUser, policyView } from "@party-stack/ontology-backend/policy";
import {
    boundedReader,
    durableSelection,
    executeQuery,
    forgetQueryState,
    planScheduledRead,
    queryInterests,
} from "@party-stack/ontology-backend/query";
import { immutableDefinition, type SubscriptionDefinition } from "@party-stack/ontology-spec";
import { objectTypeId } from "@party-stack/ontology-spec";
import { SubscriptionDefinitionSchema, validateSubscription } from "@party-stack/ontology-spec/effect";
import { eq, field, ontologyDefinitionHash } from "@party-stack/ontology-storage";
import {
    afterCommit,
    Table,
    transactionMode,
    type TablesService,
} from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Effect, Schema } from "effect";
import { deadlineQueue } from "./deadlines.js";
import { readAtDispatch, type SubscriptionSource } from "./delivery.js";
import { installedDeliveries } from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import { interestsIndex, observeInterests } from "./interests.js";
import { checkpoints as defaultQueue, type Signal, markObservation, writeCheckpoint } from "./observation.js";
import { subscriptionScope, subscriptionState } from "./owned.js";
import { activateDeliveries, deliveryScope } from "./receivers.js";
import { intervalQuery, entryKey, prepareRule } from "./rule.js";
import { prepareMembers, retireRule, saveBaseline, stateOf } from "./runner.js";
import type { ObservedQuery, RunState } from "./types.js";

interface Registration {
    readonly object: string;
    readonly path: string;
    readonly user: string | number;
    readonly definition: SubscriptionDefinition;
    readonly interests: readonly string[];
}
const defaultRegistrations = Table.make<Registration>({ name: "party-stack:subscription:registrations" });
const unavailable = (reason: string) =>
    new RuntimeError({ operation: "subscription", cause: new Error(reason) });

/** Transfer a retired in-process rule into an application migration. The
 * old owner must be stopped. Require the transaction that will commit the
 * replacement data, so a failed upgrade cannot lose any retry deadlines. */
export const takeLocalSubscription = Effect.fnUntraced(function* (tables: TablesService, name: string) {
    if ((yield* transactionMode(tables)) !== "readwrite")
        return yield* unavailable("Migrate subscriptions inside a write transaction.");
    const states = new Map<string, RunState>();
    const signal = yield* tables.get(defaultQueue, name, { forUpdate: true });
    if (!signal) return states;
    if (yield* tables.get(defaultRegistrations, name))
        return yield* unavailable("A stored handle must be retired with its owner.");
    for (const { value } of yield* retireRule(tables, name)) {
        const state = stateOf(value);
        if (state) states.set(state.key, state);
    }
    return states;
});

const address = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Union([Schema.String, Schema.Number])]))
);
const objectField = field("object");
const decode = Schema.decodeUnknownSync(SubscriptionDefinitionSchema, { onExcessProperty: "error" });
const rejected = () =>
    new BackendError({
        operation: "subscribe",
        kind: "InvalidRequest",
        message: "Invalid or unavailable subscription.",
        retryable: false,
        actionOutcome: "not-committed",
    });

/** One indexed deadline source for a whole owned ontology. Installation,
 * baseline and retirement all join the object's actual write transaction.
 * No poll of user-managed catalog rows and no idle fiber per stored handle. */
export const manageSubscriptions = Effect.fn("Subscription.manage")(function* (
    owner: OwnedBackendService,
    sourceFor: (user: string | number) => SubscriptionSource,
    project: SubscriptionWriter["project"]
) {
    const manage = owner.storage.manageSubscriptions;
    const runtime = yield* Runtime;
    const { tables, scheduler } = runtime;
    const ir = owner.storage.ir;
    // Older deployments use the runtime's own namespace. Extra inventories
    // share the transaction and scheduler but never each other's durable queues.
    const key = (name: string) =>
        owner.storage.namespace === runtime.namespace
            ? name
            : JSON.stringify([name, owner.storage.namespace]);
    const registrations = Table.make<Registration>({ name: key(defaultRegistrations.name) });
    const installed = Table.make<string>({ name: key("party-stack:subscription:schema") });
    const checkpoints = Table.make<Signal>({ name: key(defaultQueue.name) });
    const previous = yield* tables.get(installed, "active");
    if (!manage && previous === undefined) return;
    // A stored once and a private receiver use exactly the same
    // receiver, receipt leases, shared watches and indexed activation queue.
    // The creator identity comes from the action and is never an input.
    const identity = JSON.stringify(["subscriptions", owner.storage.namespace]);
    const singles =
        manage || (yield* installedDeliveries(deliveryScope(identity, ir)))
            ? yield* activateDeliveries({
                  owner,
                  identity,
                  ir,
                  functions: {},
                  forUser: sourceFor,
                  guard: (id) =>
                      Effect.flatMap(readAtDispatch(tables, registrations, id), (row) =>
                          row?.definition.kind === "once" ? Effect.void : Effect.fail(rejected())
                      ).pipe(Effect.mapError(rejected)),
              })
            : undefined;
    yield* prepareMembers(tables);
    yield* tables.ensureIndex(registrations, { name: "owner", field: objectField });
    yield* tables.ensureIndex(registrations, interestsIndex);
    const queue = yield* deadlineQueue(checkpoints, key("subscriptions"));
    const write = (id: string) => writeCheckpoint(tables, scheduler.refresh, id, checkpoints);
    const context = yield* Effect.context<Runtime | import("effect").Scope.Scope>();
    const active = new Map<string, Effect.Effect<void, unknown>>();
    const retire = Effect.fnUntraced(function* (id: string, item: Registration) {
        if (item.definition.kind === "once") {
            if (!singles) return yield* rejected();
            yield* tables.delete(registrations, id);
            yield* singles.store.retire(id);
            return;
        }
        yield* tables.get(checkpoints, id, { forUpdate: true });
        yield* tables.delete(registrations, id);
        yield* retireRule(tables, id, checkpoints);
        yield* afterCommit(
            tables,
            Effect.sync(() => {
                active.delete(id);
            })
        );
        yield* scheduler.refresh;
    });

    // Migrations write the new layout directly, bypassing action hooks. Check
    // only on a definition change and only the owners with registrations.
    // The marker is committed with retirement, so a crash after the layout
    // switch but before the scheduler starts cannot skip this pass.
    // Store the stable type ID with the primary key. Rename either the
    // type or its owning property without allocating another subscription.
    const types = new Map(ir.objectTypes.map((t) => [t.name, objectTypeId(t)]));
    const revision = manage
        ? "id:" + (yield* ontologyDefinitionHash(ir).pipe(Effect.mapError(rejected)))
        : undefined;
    if (revision !== previous) {
        const fields = subscriptionFields(ir);
        yield* owner.storage.transaction((tx) =>
            Effect.gen(function* () {
                const current = yield* tables.get(installed, "active", { forUpdate: true });
                if (current === revision) return;
                const names = new Map([...types].map(([name, id]) => [id, name]));
                for (const row of yield* tables.query(registrations)) {
                    const id = String(row.key);
                    const [ownerKey, key] = yield* address(row.value.object).pipe(Effect.mapError(rejected));
                    const stable = current?.startsWith("id:") ? ownerKey : (types.get(ownerKey) ?? ownerKey);
                    const item = { ...row.value, object: JSON.stringify([stable, key]) };
                    const objectType = names.get(stable);
                    const inspect = objectType !== undefined ? fields.get(objectType) : undefined;
                    const slots = inspect && (yield* inspect(yield* tx.get(objectType!, key)));
                    const path = slots?.get(id);
                    if (path === undefined) {
                        yield* retire(id, item);
                        continue;
                    }
                    if (item.definition.kind === "once") {
                        yield* tables.put(registrations, id, { ...item, path });
                        continue;
                    }
                    // Recompile policy dependencies even for unchanged queries.
                    // An incompatible rule stays attached but dormant, so a user
                    // may replace it and a later compatible release can resume it.
                    const validation = yield* Effect.result(
                        Effect.try(() => validateSubscription(ir, item.definition))
                    );
                    if (validation._tag === "Failure") {
                        yield* tables.put(registrations, id, { ...item, path, interests: [] });
                        const signal = yield* tables.get(checkpoints, id, { forUpdate: true });
                        if (signal) yield* write(id)({ ...signal, at: null, lease: undefined });
                        yield* forgetQueryState(tables, subscriptionScope(id));
                        continue;
                    }
                    const plan = validation.success;
                    if (plan.kind === "once") return yield* rejected();
                    const interests =
                        plan.kind === "onSchedule"
                            ? []
                            : yield* queryInterests(ir, plan.query, undefined, item.user);
                    yield* tables.put(registrations, id, { ...item, path, interests });
                    yield* markObservation(tables, id, false, checkpoints, write(id));
                }
                if (revision !== undefined) yield* tables.put(installed, "active", revision);
                else yield* tables.delete(installed, "active");
            })
        );
    }
    if (!manage) return;
    const attach = Effect.fnUntraced(function* (id: string) {
        const value = active.get(id);
        if (value) {
            active.delete(id);
            active.set(id, value);
            return value;
        }
        const item = yield* tables.get(registrations, id);
        if (!item) return;
        const source = sourceFor(item.user);
        // Retirement takes this same lock before deleting the registration.
        // Check inside the destination action, after the user's claims have
        // resolved. A completed delete wins even if dispatch was queued.
        const guard = Effect.flatMap(readAtDispatch(tables, checkpoints, id), (row) =>
            row ? Effect.void : Effect.fail(rejected())
        ).pipe(Effect.mapError(rejected));
        const install = yield* Effect.try({
            try: () => prepareRule(ir, source, id, item.definition, guard, checkpoints),
            catch: rejected,
        });
        const { runDue } = yield* Effect.provide(install, context);
        // Only compiled readers are cached. Operator state and membership
        // remain in Tables when a reader is evicted.
        if (active.size >= 64) active.delete(active.keys().next().value!);
        active.set(id, runDue);
        return runDue;
    });
    yield* manage({
        project,
        commit: ({ objectType, key }, slots, tx) =>
            Effect.gen(function* () {
                const object = JSON.stringify([types.get(objectType), key]);
                const existing = yield* tables.query(registrations, { where: eq(objectField, object) });
                const keep = new Set<string>();
                for (const { key, value } of existing) {
                    const id = String(key);
                    if (slots.get(id)?.path === value.path) {
                        keep.add(id);
                        continue;
                    }
                    yield* retire(id, value);
                }
                for (const [id, slot] of slots) {
                    if (keep.has(id)) continue;
                    const { draft } = slot;
                    if (!draft) return yield* rejected();
                    const { projection } = draft;
                    const { definition, plan } = yield* Effect.try({
                        try: () => {
                            const definition = immutableDefinition(decode(draft.definition));
                            if (draft.request !== projection.visible)
                                validateSubscription(draft.request, definition);
                            const plan = validateSubscription(projection.visible, definition);
                            validateSubscription(ir, definition);
                            if (
                                !owner.externalReceipts?.has(plan.action.name) &&
                                !supportsActionRetry(owner, plan.action.name)
                            )
                                throw rejected();
                            return { definition, plan };
                        },
                        catch: rejected,
                    });
                    if (plan.kind === "once") {
                        if (definition.kind !== "once") return yield* rejected();
                        if (definition.onResult) {
                            const target = ir.actionTypes.find(
                                (a) => a.name === definition.onResult?.actionType
                            );
                            if (!target?.program || !supportsActionRetry(owner, target.name))
                                return yield* rejected();
                        }
                        if (!singles) return yield* rejected();
                        yield* tables.put(registrations, id, {
                            object,
                            path: slot.path,
                            user: draft.user,
                            definition,
                            interests: [],
                        });
                        yield* singles.runner
                            .start(definition, { id, parameters: plan.parameters, at: plan.at })
                            .pipe(Effect.provideService(CurrentUser, draft.user), Effect.mapError(rejected));
                        continue;
                    }
                    const interests =
                        plan.kind === "onSchedule"
                            ? []
                            : yield* queryInterests(ir, plan.query, undefined, draft.user);
                    yield* tables.put(registrations, id, {
                        object,
                        path: slot.path,
                        user: draft.user,
                        definition,
                        interests,
                    });
                    if (plan.kind === "onEnter" && plan.includeExisting) {
                        // The first authorized snapshot supplies the initial work.
                        // Commit its wake alongside the object, never dispatch inline.
                        yield* write(id)({ at: 0, pending: null });
                        continue;
                    }
                    const key = entryKey(plan);
                    const read: Pick<ObservedQuery<Record<string, unknown>>, "read"> = plan.kind ===
                    "onSchedule"
                        ? intervalQuery(plan.intervalMs)
                        : planScheduledRead(
                              (document) =>
                                  Effect.gen(function* () {
                                      const view = yield* policyView(
                                          { ir: projection.ir, ...tx },
                                          projection.context
                                      );
                                      return yield* executeQuery(document, {
                                          reader: boundedReader(
                                              { ...view.reader, ir: projection.visible },
                                              owner.readLimits
                                          ),
                                          context: projection.visibleContext,
                                          canReadProperty: view.canReadProperty,
                                      }).pipe(Effect.map((result) => result.value));
                                  }),
                              projection.visible,
                              plan.query,
                              (value) => value[plan.root.name] as Record<string, unknown>[]
                          );
                    // Prime the same plan used for subsequent deliveries. The
                    // initial action still owns this snapshot and its rollback.
                    const baseline =
                        plan.kind !== "onSchedule" && !owner.readLimits
                            ? yield* maintainAuthorizedQuery({ read: (body) => body(tx) }, projection)(
                                  plan.query,
                                  durableSelection(plan.query, undefined, {
                                      ...subscriptionState(
                                          { tables, scope: subscriptionScope(id) },
                                          owner,
                                          plan.query
                                      ),
                                      identify: key,
                                      project: (value) => value[plan.root.name] as Record<string, unknown>[],
                                  })
                              )(Effect.succeed(null)).pipe(Effect.mapError(rejected))
                            : undefined;
                    if (baseline) yield* baseline.commit;
                    const snapshot = baseline ?? (yield* Effect.mapError(read.read, rejected));
                    const entries = new Map<string, { revision: string }>();
                    for (const row of snapshot.rows) {
                        const identity = key(row);
                        if (!identity || entries.has(identity)) return yield* rejected();
                        entries.set(identity, { revision: plan.kind === "onChange" ? fingerprint(row) : "" });
                    }
                    if (entries.size) yield* saveBaseline(tables, id, entries);
                    yield* write(id)({ at: snapshot.next ?? null });
                }
            }),
    });
    yield* observeInterests(
        owner,
        tables,
        (where) => tables.query(registrations, { where }),
        (id, writes) => markObservation(tables, id, false, checkpoints, write(id), writes)
    );
    yield* queue.attach((id, _signal, now) =>
        Effect.gen(function* () {
            const attempt = yield* Effect.result(Effect.flatMap(attach(id), (work) => work ?? Effect.void));
            if (attempt._tag === "Failure") {
                // An unavailable creator must not block a different subscriber.
                // Preserve its initial membership and any concurrent writes.
                yield* tables.withTransaction(
                    Effect.gen(function* () {
                        const prior = yield* tables.get(checkpoints, id, { forUpdate: true });
                        if (prior?.managedAt !== undefined && prior.managedAt <= now)
                            yield* write(id)({ ...prior, at: now + 60_000 });
                    })
                );
            }
        })
    );
});
