import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import {
    subscriptionFields,
    maintainAuthorizedQuery,
    type SubscriptionWriter,
    type OwnedBackendService,
} from "@party-stack/ontology-backend/owned";
import { policyView } from "@party-stack/ontology-backend/policy";
import {
    boundedReader,
    durableSelection,
    executeQuery,
    forgetQueryState,
    planScheduledRead,
    queryInterests,
} from "@party-stack/ontology-backend/query";
import { immutableDefinition, type SubscriptionDefinition } from "@party-stack/ontology-spec";
import { SubscriptionDefinitionSchema, validateSubscription } from "@party-stack/ontology-spec/effect";
import { and, eq, field, gte, lte, ontologyDefinitionHash } from "@party-stack/ontology-storage";
import { afterCommit, Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Clock, Effect, Schema } from "effect";
import { fingerprint } from "./identity.js";
import { interestsIndex, observeInterests } from "./interests.js";
import { checkpoints, markObservation, writeCheckpoint } from "./observation.js";
import { subscriptionScope, subscriptionState } from "./owned.js";
import { intervalQuery, entryKey, prepareRule } from "./rule.js";
import { prepareMembers, retireRule, saveBaseline } from "./runner.js";
import type { SubscriptionSource } from "./delivery.js";
import type { ObservedQuery } from "./types.js";

interface Registration {
    readonly object: string;
    readonly path: string;
    readonly user: string | number;
    readonly definition: SubscriptionDefinition;
    readonly interests: readonly string[];
}
const registrations = Table.make<Registration>({ name: "party-stack:subscription:registrations" });
const installed = Table.make<string>({ name: "party-stack:subscription:schema" });
const address = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Union([Schema.String, Schema.Number])]))
);
const objectField = field("object");
const deadline = field("managedAt");
const orderBy = [{ field: deadline }];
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
    const previous = yield* tables.get(installed, "active");
    if (!manage && previous === undefined) return;
    yield* prepareMembers(tables);
    yield* tables.ensureIndex(registrations, { name: "owner", field: objectField });
    yield* tables.ensureIndex(registrations, interestsIndex);
    yield* tables.ensureIndex(checkpoints, { name: "managedAt", field: deadline });
    const write = (id: string) => writeCheckpoint(tables, scheduler.refresh, id, true);
    const context = yield* Effect.context<Runtime | import("effect").Scope.Scope>();
    const active = new Map<string, Effect.Effect<void, unknown>>();
    const retire = Effect.fnUntraced(function* (id: string) {
        yield* tables.get(checkpoints, id, { forUpdate: true });
        yield* tables.delete(registrations, id);
        yield* retireRule(tables, id);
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
    const revision = manage ? yield* ontologyDefinitionHash(ir).pipe(Effect.mapError(rejected)) : undefined;
    if (revision !== previous) {
        const fields = subscriptionFields(ir);
        yield* owner.storage.transaction((tx) =>
            Effect.gen(function* () {
                if ((yield* tables.get(installed, "active", { forUpdate: true })) === revision) return;
                for (const row of yield* tables.query(registrations)) {
                    const id = String(row.key);
                    const item = row.value;
                    const [objectType, key] = yield* address(item.object).pipe(Effect.mapError(rejected));
                    const inspect = fields.get(objectType);
                    const slots = inspect && (yield* inspect(yield* tx.get(objectType, key)));
                    const path = slots?.get(id);
                    if (path === undefined) {
                        yield* retire(id);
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
                    const interests =
                        plan.kind === "onSchedule"
                            ? []
                            : yield* queryInterests(ir, plan.query, undefined, item.user);
                    yield* tables.put(registrations, id, { ...item, path, interests });
                    yield* markObservation(tables, id, false, true, write(id));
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
        const guard = Effect.flatMap(tables.get(checkpoints, id, { forUpdate: true }), (row) =>
            row ? Effect.void : Effect.fail(rejected())
        ).pipe(Effect.mapError(rejected));
        const install = yield* Effect.try({
            try: () => prepareRule(ir, source, id, item.definition, guard),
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
        commit: (object, slots, tx) =>
            Effect.gen(function* () {
                const existing = yield* tables.query(registrations, { where: eq(objectField, object) });
                const keep = new Set<string>();
                for (const { key, value } of existing) {
                    const id = String(key);
                    if (slots.get(id)?.path === value.path) {
                        keep.add(id);
                        continue;
                    }
                    yield* retire(id);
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
                            if (!supportsActionRetry(owner, plan.action.name)) throw rejected();
                            return { definition, plan };
                        },
                        catch: rejected,
                    });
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
        (id, writes) => markObservation(tables, id, false, true, write(id), writes)
    );
    yield* scheduler.register("subscriptions", {
        next: Effect.map(
            tables.query(checkpoints, { where: gte(deadline, 0), orderBy, limit: 1 }),
            (rows) => rows[0]?.value.managedAt ?? null
        ),
        runDue: Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const due = yield* tables.query(checkpoints, {
                where: and(gte(deadline, 0), lte(deadline, now)),
                orderBy,
                limit: 32,
            });
            for (const { key } of due) {
                const id = String(key);
                const attempt = yield* Effect.result(
                    Effect.flatMap(attach(id), (work) => work ?? Effect.void)
                );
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
            }
        }),
    });
});
