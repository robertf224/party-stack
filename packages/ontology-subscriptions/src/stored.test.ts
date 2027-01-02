import { it } from "@effect/vitest";
import { BackendError, type ActionRequest } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { CurrentActionAuthorization, CurrentUser } from "@party-stack/ontology-backend/policy";
import { onEnter, onChange, onExit, onSchedule, once } from "@party-stack/ontology-spec";
import { schema as s } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { subscribe, updateObject } from "@party-stack/ontology-spec/program";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { sub, selectField, field } from "@party-stack/ontology-spec/query/ir";
import { Runtime } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { fixture } from "./fixture.js";
import { manageSubscriptions } from "./hosting.js";
import { checkpoints } from "./observation.js";

const delayed = (ticket: string, ms: number) =>
    once(
        { at: Temporal.Instant.fromEpochMilliseconds(ms) },
        { actionType: "notify", parameters: { ticket } }
    );

const assignment = s.ontology({
    id: "work",
    objectTypes: {
        Ticket: s.objectType({ primaryKey: "id", properties: { id: s.string(), stage: s.string() } }),
        Rule: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), listener: s.subscription(), reservation: s.optional(s.string()) },
        }),
        Notice: s.objectType({ primaryKey: "ticket", properties: { ticket: s.string() } }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        follow: s.actionType({
            parameters: { id: s.string(), definition: s.subscriptionDefinition() },
            program: ({ id, definition }) => [createObject("Rule", { id, listener: subscribe(definition) })],
        }),
        replace: s.actionType({
            parameters: { rule: objectReference("Rule"), definition: s.subscriptionDefinition() },
            program: ({ rule, definition }) => [updateObject(rule, { listener: subscribe(definition) })],
        }),
        reserve: s.actionType({ parameters: { ticket: s.string() }, returnType: s.string() }),
        save: s.actionType({
            parameters: { id: objectReference("Rule"), result: s.string() },
            program: ({ id, result }) => [
                updateObject(id, {
                    reservation: result,
                    listener: subscribe(delayed("confirmed", 2000)),
                }),
            ],
        }),
        externalSave: s.actionType({ parameters: { id: objectReference("Rule"), result: s.string() } }),
        changed: s.actionType({
            parameters: { ticket: s.string(), stage: s.string() },
            program: ({ ticket }) => [createObject("Notice", { ticket })],
        }),
        notify: s.actionType({
            parameters: { ticket: s.string() },
            program: (parameters) => [createObject("Notice", parameters)],
        }),
    }),
});
const rule = (stage: string) =>
    onEnter(
        queryBuilder<typeof assignment.Type>()
            .from({ t: "Ticket" })
            .where(({ t }) => eq(t.stage, stage))
            .select(({ t }) => ({ ticket: t.id })),
        { actionType: "notify" }
    );
const schemas = compileEffectSchemas(assignment);
const setup = Effect.gen(function* () {
    const { open, slot } = yield* fixture();
    const calls: { user: string | number; request: ActionRequest }[] = [];
    let before = Effect.void;
    let lost = false;
    let canSave = true;
    let reservations = 0;
    const session = Effect.gen(function* () {
        const runtime = yield* open;
        const owner = yield* makeOwnedBackend({
            ir: assignment,
            mutators: {
                reserve: (_tx, { parameters }) =>
                    Effect.sync(() => {
                        reservations++;
                        return "reserved-" + String(parameters.ticket);
                    }),
            },
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* manageSubscriptions(
            owner,
            (user) => ({
                identity: JSON.stringify(user),
                owner,
                backend: {
                    ...owner,
                    applyAction: (request) =>
                        Effect.gen(function* () {
                            calls.push({ user, request });
                            yield* before;
                            const receipt = yield* apply(user, request);
                            if (lost) {
                                lost = false;
                                return yield* new BackendError({
                                    operation: "applyAction",
                                    kind: "Unavailable",
                                    message: "Lost reply",
                                    retryable: true,
                                });
                            }
                            return receipt;
                        }),
                },
            }),
            (_user, request) => Effect.succeed(request)
        ).pipe(Effect.provideService(Runtime, runtime));
        const apply = (user: string | number | undefined, request: ActionRequest) =>
            owner.applyAction(request).pipe(
                Effect.provideService(CurrentUser, user),
                Effect.provideService(CurrentActionAuthorization, {
                    scope: JSON.stringify([user]),
                    projection: {
                        ir: {
                            ...assignment,
                            policy: {
                                objects: {
                                    select: [
                                        sub("tickets", {
                                            from: { source: { objectType: "Ticket" }, binding: "t" },
                                            select: ["id", "stage"].map((k) => selectField(k, field("t", k))),
                                        }),
                                    ],
                                },
                            },
                        },
                        visible: assignment,
                        context: {},
                    },
                    parameterSchemas: schemas.actionParameterSchemas,
                    apply: (tx, request) =>
                        request.name === "save" && !canSave
                            ? Effect.fail(
                                  new BackendError({
                                      operation: "applyAction",
                                      kind: "Forbidden",
                                      message: "Permission revoked.",
                                      retryable: false,
                                      actionOutcome: "not-committed",
                                  })
                              )
                            : Effect.succeed({ read: tx, parameters: request.parameters }),
                })
            );
        const follow = (id = "test", definition: unknown = rule("new"), user: string | number = "alice") =>
            apply(user, { name: "follow", id: "follow-" + id, parameters: { id, definition } });
        const replace = (definition: unknown) =>
            apply("bob", {
                name: "replace",
                id: crypto.randomUUID(),
                parameters: { rule: "test", definition },
            });
        const get = (id = "test") => owner.storage.read((tx) => tx.get("Rule", id));
        const remove = (id = "test") => owner.storage.transaction((tx) => tx.delete("Rule", id));
        const put = (id: string, stage = "new") =>
            owner.storage.transaction((tx) => tx.put("Ticket", { id, stage }));
        yield* runtime.scheduler.start;
        return { runtime, owner, wake: runtime.scheduler.wake, apply, follow, replace, get, remove, put };
    });
    return {
        session,
        calls,
        slot,
        reservations: () => reservations,
        revokeSave: () => {
            canSave = false;
        },
        lose: () => {
            lost = true;
        },
        hook: (fn: Effect.Effect<void>) => {
            before = fn;
        },
    };
});

const tickets = queryBuilder<typeof assignment.Type>().from({ t: "Ticket" });

it.effect("initial entry is opt-in, survives shutdown and uses current membership", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(session, scope);
        yield* first.put("kept");
        yield* first.put("gone");
        yield* first.follow(
            "initial",
            onEnter(
                tickets.select(({ t }) => ({ ticket: t.id })),
                { actionType: "notify", includeExisting: true }
            )
        );
        expect(calls).toEqual([]);
        yield* first.owner.storage.transaction((tx) => tx.delete("Ticket", "gone"));
        yield* Scope.close(scope, Exit.void);
        const next = yield* session;
        yield* next.wake;
        yield* next.put("kept", "other");
        yield* next.wake;
        expect(calls.map((c) => c.request.parameters)).toEqual([{ ticket: "kept" }]);
    })
);

it.effect("a change requires continuous membership and a different projection", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(session, scope);
        yield* first.put("keep");
        yield* first.follow(
            "changes",
            onChange(
                tickets.select(({ t }) => ({ ticket: t.id, stage: t.stage })),
                { actionType: "changed" }
            )
        );
        yield* first.put("added");
        yield* first.put("keep");
        yield* first.wake;
        yield* first.owner.storage.transaction((tx) => tx.delete("Ticket", "added"));
        yield* first.wake;
        expect(calls).toEqual([]);
        yield* Scope.close(scope, Exit.void);
        const next = yield* session;
        yield* next.put("keep", "changed");
        yield* next.put("added", "again");
        yield* next.wake;
        yield* next.put("keep", "changed");
        yield* next.wake;
        expect(calls.map((c) => c.request.parameters)).toEqual([{ ticket: "keep", stage: "changed" }]);
    })
);

it.effect("exit delivers only the key, including on retry after deletion", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, lose } = yield* setup;
        const { follow, put, owner, wake } = yield* session;
        const selected = tickets.where(({ t }) => eq(t.stage, "new"));
        expect(
            yield* Effect.isFailure(
                follow(
                    "bad",
                    onExit(
                        selected.select(({ t }) => ({ ticket: t.id, stage: t.stage })),
                        { actionType: "changed" }
                    )
                )
            )
        ).toBe(true);
        yield* put("removed");
        yield* follow(
            "exits",
            onExit(
                selected.select(({ t }) => ({ ticket: t.id })),
                { actionType: "notify" }
            )
        );
        yield* put("left");
        yield* wake;
        expect(calls).toEqual([]);
        lose();
        yield* owner.storage.transaction((tx) => tx.delete("Ticket", "removed"));
        yield* wake;
        expect(calls.map((c) => c.request.parameters)).toEqual([{ ticket: "removed" }]);
        yield* TestClock.adjust(1000);
        yield* wake;
        expect(calls[1]?.request.id).toBe(calls[0]?.request.id);
        yield* put("left", "other");
        yield* wake;
        yield* put("left", "later");
        yield* wake;
        expect(calls.map((c) => c.request.parameters)).toEqual([
            { ticket: "removed" },
            { ticket: "removed" },
            { ticket: "left" },
        ]);
    })
);

it.effect("baseline, receipt and registration survive closing before the first wake", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(session, scope);
        yield* first.put("already");
        const receipt = yield* first.follow();
        yield* first.put("immediate");
        yield* Scope.close(scope, Exit.void);
        const next = yield* session;
        expect(yield* next.follow()).toEqual(receipt);
        yield* next.wake;
        expect(calls.map((c) => [c.user, c.request.parameters.ticket])).toEqual([["alice", "immediate"]]);
        const old = yield* next.get();
        yield* next.put("queued");
        yield* next.replace(rule("other"));
        expect((yield* next.get())?.listener).not.toEqual(old?.listener);
        yield* next.put("second", "other");
        yield* next.wake;
        yield* next.remove();
        yield* next.put("retired", "other");
        yield* next.wake;
        expect(calls.map((c) => [c.user, c.request.parameters.ticket])).toEqual([
            ["alice", "immediate"],
            ["bob", "second"],
        ]);
    })
);

it.effect("rejected or copied handles cannot install or cancel someone else's work", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls } = yield* setup;
        const { owner, apply, get, follow, replace, put, wake } = yield* session;
        const definition = rule("new");
        expect(
            yield* Effect.isFailure(
                apply(undefined, { name: "follow", id: "anonymous", parameters: { id: "test", definition } })
            )
        ).toBe(true);
        expect(yield* Effect.isFailure(follow("test", { ...definition, user: "admin" }))).toBe(true);
        expect(yield* get()).toBeUndefined();
        yield* follow();
        const saved = yield* get();
        expect(yield* Effect.isFailure(replace({ ...definition, actionType: "missing" }))).toBe(true);
        for (const listener of [saved!.listener, { subscriptionId: "made-up" }]) {
            expect(
                yield* Effect.isFailure(
                    owner.storage.transaction((tx) => tx.put("Rule", { id: "copy", listener }))
                )
            ).toBe(true);
            expect(yield* get("copy")).toBeUndefined();
        }
        expect(yield* get()).toEqual(saved);
        yield* put("visible");
        yield* wake;
        expect(calls.map((c) => c.user)).toEqual(["alice"]);
    })
);

it.effect(
    "retirement in the first action fences the rest of the batch and its acknowledgement",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls, hook, slot } = yield* setup;
            const { owner, follow, remove, put, wake, get, runtime } = yield* session;
            const maintenance = slot.at;
            yield* follow();
            hook(remove().pipe(Effect.orDie));
            for (const key of ["1", "2", "3"]) yield* put(key);
            yield* wake;
            yield* wake;
            expect(yield* get()).toBeUndefined();
            expect(calls).toHaveLength(1);
            expect(yield* owner.storage.read((tx) => tx.loadSubset("Notice"))).toEqual([]);
            expect(yield* runtime.tables.query(checkpoints)).toEqual([]);
            expect(slot.at).toEqual(maintenance);
        })
);

it.effect("one lost acknowledgement replays with the original key across activations", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, lose } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(session, scope);
        yield* first.follow();
        lose();
        yield* first.put("delivered");
        yield* first.wake;
        expect(calls).toHaveLength(1);
        yield* Scope.close(scope, Exit.void);
        yield* TestClock.adjust(1000);
        const next = yield* session;
        yield* next.wake;
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(calls[0]);
        yield* TestClock.adjust(5000);
        yield* next.wake;
        expect(calls).toHaveLength(2);
    })
);

it.effect(
    "ten-minute ticks coalesce on restart, retry with one receipt, and stay phase aligned",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls, lose } = yield* setup;
            const scope = yield* Scope.fork(yield* Effect.scope);
            const first = yield* Scope.provide(session, scope);
            yield* TestClock.adjust(17_000);
            const schedule = onSchedule(
                { every: { minutes: 10 } },
                { actionType: "notify", parameters: { ticket: "periodic" } }
            );
            yield* first.follow("test", schedule, 42);
            yield* first.wake;
            yield* TestClock.adjust(582_999);
            yield* first.wake;
            expect(calls).toHaveLength(0);
            yield* TestClock.adjust(1);
            lose();
            yield* first.wake;
            expect(calls).toHaveLength(1);
            yield* Scope.close(scope, Exit.void);
            yield* TestClock.adjust(1000);
            const next = yield* session;
            yield* next.wake;
            expect(calls[0]).toMatchObject({ user: 42, request: { parameters: { ticket: "periodic" } } });
            expect(calls[1]).toEqual(calls[0]);
            yield* TestClock.adjust(3 * 600_000 + 282);
            yield* next.wake;
            yield* next.wake;
            expect(calls).toHaveLength(3);
            expect(calls[2]!.request.id).not.toEqual(calls[0]!.request.id);
            yield* TestClock.adjust(600_000 - 1282);
            yield* next.wake;
            expect(calls).toHaveLength(4);
            yield* next.remove();
            yield* TestClock.adjust(600_000);
            yield* next.wake;
            expect(calls).toHaveLength(4);
        })
);

it.effect("a later tick cannot erase an unconfirmed delivery while the runtime is asleep", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, lose } = yield* setup;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const first = yield* Scope.provide(session, scope);
        yield* first.follow(
            "test",
            onSchedule(
                { every: { seconds: 1 } },
                { actionType: "notify", parameters: { ticket: "periodic" } }
            )
        );
        yield* TestClock.adjust(1000);
        lose();
        yield* first.wake;
        expect(calls).toHaveLength(1);
        yield* Scope.close(scope, Exit.void);
        yield* TestClock.adjust(6350);
        const next = yield* session;
        yield* next.wake;
        yield* next.wake;
        expect(calls).toHaveLength(3);
        expect(calls[1]).toEqual(calls[0]);
        expect(calls[2]!.request.id).not.toBe(calls[0]!.request.id);
        yield* TestClock.adjust(649);
        yield* next.wake;
        expect(calls).toHaveLength(3);
        yield* TestClock.adjust(1);
        yield* next.wake;
        expect(calls).toHaveLength(4);
    })
);

it.effect(
    "bounded entry windows yield between batches even if an action continuously refills the window",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, hook, calls, slot } = yield* setup;
            const { owner, follow, put, wake } = yield* session;
            for (const id of ["a", "b", "c"]) yield* put(id);
            yield* follow(
                "heads",
                onEnter(
                    tickets
                        .orderBy(({ t }) => t.id)
                        .limit(1)
                        .select(({ t }) => ({ ticket: t.id })),
                    { actionType: "notify", includeExisting: true }
                )
            );
            hook(
                Effect.orDie(
                    owner.storage.transaction((tx) =>
                        tx.delete("Ticket", String(calls.at(-1)!.request.parameters.ticket))
                    )
                )
            );
            for (const size of [1, 2, 3]) {
                yield* wake;
                expect(calls.map((c) => c.request.parameters.ticket)).toEqual(["a", "b", "c"].slice(0, size));
                expect(slot.at).toBe(0);
            }
            yield* wake;
            expect(calls).toHaveLength(3);
            expect(slot.at).not.toBe(0);
        })
);

it.effect("two owned namespaces on the same runtime register independent subscription queues", () =>
    Effect.gen(function* () {
        const { open } = yield* fixture();
        const runtime = yield* open;
        for (const namespace of ["north", "south"]) {
            const owner = yield* makeOwnedBackend({ ir: assignment, namespace }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            yield* manageSubscriptions(
                owner,
                (user) => ({ identity: String(user), owner, backend: owner }),
                (_, projection) => Effect.succeed(projection)
            ).pipe(Effect.provideService(Runtime, runtime));
        }
        yield* runtime.scheduler.start;
        yield* runtime.scheduler.wake;
    })
);

const whenOpen = (ticket: string, timeoutMs?: number) =>
    once(
        {
            when: tickets.where(({ t }) => eq(t.stage, "new")).select(({ t }) => ({ id: t.id })),
            timeoutMs,
        },
        { actionType: "notify", parameters: { ticket } }
    );

it.effect("one delivery survives downtime and uses its creator and original deadline", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, slot } = yield* setup;
        const first = yield* Scope.fork(yield* Effect.scope);
        const old = yield* Scope.provide(session, first);
        yield* old.follow("future", delayed("a", 255), 42);
        expect(slot.at).toBe(255);
        yield* old.wake;
        expect(calls).toHaveLength(0);
        yield* Scope.close(first, Exit.void);
        yield* TestClock.adjust(300);
        const active = yield* session;
        yield* active.wake;
        yield* TestClock.adjust(300);
        yield* active.wake;
        expect(calls).toMatchObject([{ user: 42, request: { name: "notify", parameters: { ticket: "a" } } }]);
        expect(yield* active.owner.storage.read((tx) => tx.get("Notice", "a"))).toBeDefined();
        yield* active.remove("future");
    })
);
it.effect("a one-time predicate consumes current membership once regardless of row count", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls } = yield* setup;
        const { follow, put, wake } = yield* session;
        yield* put("1");
        yield* put("2");
        yield* follow("a", whenOpen("match"));
        yield* wake;
        yield* put("3");
        yield* wake;
        expect(calls).toMatchObject([{ user: "alice", request: { parameters: { ticket: "match" } } }]);
    })
);
it.effect(
    "shared predicates detach on retirement, preserve deadlines and never replay a completed match",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls } = yield* setup;
            const first = yield* Scope.fork(yield* Effect.scope);
            const old = yield* Scope.provide(session, first);
            for (const key of ["a", "b", "c", "d"])
                yield* old.follow(key, whenOpen(key, key === "b" ? 500 : 1000));
            yield* old.wake;
            yield* old.remove("a");
            yield* Scope.close(first, Exit.void);
            const active = yield* session;
            yield* TestClock.adjust(500);
            yield* active.wake;
            expect(calls).toHaveLength(0);
            yield* active.put("one");
            yield* active.wake;
            yield* active.wake;
            expect(calls.map((c) => c.request.parameters.ticket).sort()).toEqual(["c", "d"]);
            yield* active.put("another");
            yield* active.wake;
            expect(calls).toHaveLength(2);
        })
);
it.effect(
    "replacement and deletion fence an already selected delivery inside the destination write",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls, hook } = yield* setup;
            const { follow, replace, remove, wake, owner } = yield* session;
            yield* follow("test", delayed("old", 0));
            hook(Effect.asVoid(Effect.orDie(replace(delayed("new", 10)))));
            yield* wake;
            expect(calls).toMatchObject([{ user: "alice", request: { parameters: { ticket: "old" } } }]);
            hook(Effect.orDie(remove()));
            yield* TestClock.adjust(10);
            yield* wake;
            expect(calls[1]).toMatchObject({ user: "bob", request: { parameters: { ticket: "new" } } });
            expect(yield* owner.storage.read((tx) => tx.loadSubset("Notice"))).toEqual([]);
        })
);
it.effect(
    "reject mixed triggers, invalid deadlines, mismatched arguments and forged principals",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls } = yield* setup;
            const { follow, get, wake } = yield* session;
            for (const bad of [
                { ...delayed("t", 0), at: "never" },
                { ...delayed("t", 0), query: whenOpen("t").query },
                { ...whenOpen("t"), timeoutMs: 0 },
                { ...whenOpen("t"), user: "someone" },
                { ...delayed("t", 0), parameters: { ticket: 1 } },
            ]) {
                expect(Exit.isFailure(yield* Effect.exit(follow("test", bad)))).toBe(true);
                expect(yield* get()).toBeUndefined();
            }
            yield* wake;
            expect(calls).toEqual([]);
        })
);

const reserve = {
    actionType: "reserve",
    parameters: { ticket: "book" },
    onResult: { actionType: "save", parameters: { id: "test" } },
} as const;
const reservation = once({ at: Temporal.Instant.fromEpochMilliseconds(0) }, reserve);

it.effect(
    "a replayed receipt saves the action result and replaces the listener as its creator",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls, reservations, lose } = yield* setup;
            const first = yield* Scope.fork(yield* Effect.scope);
            const old = yield* Scope.provide(session, first);
            yield* old.follow("test", reservation);
            const original = yield* old.get();
            lose();
            yield* old.wake;
            expect(yield* old.get()).toEqual(original);
            yield* Scope.close(first, Exit.void);
            yield* TestClock.adjust(1000);
            const resumed = yield* Scope.fork(yield* Effect.scope);
            const active = yield* Scope.provide(session, resumed);
            yield* active.wake;
            expect(reservations()).toBe(1);
            expect(calls[1]).toEqual(calls[0]);
            expect(calls[2]).toMatchObject({
                user: "alice",
                request: { name: "save", parameters: { id: "test", result: "reserved-book" } },
            });
            const saved = yield* active.get();
            expect(saved?.reservation).toBe("reserved-book");
            expect(saved?.listener).not.toEqual(original?.listener);
            yield* Scope.close(resumed, Exit.void);
            yield* TestClock.adjust(1000);
            const next = yield* session;
            expect(yield* next.get()).toEqual(saved);
            yield* next.wake;
            yield* next.wake;
            expect(calls.slice(3)).toMatchObject([
                { user: "alice", request: { name: "notify", parameters: { ticket: "confirmed" } } },
            ]);
        })
);

it.effect("a matching query delivers one result even when several rows enter", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, reservations } = yield* setup;
        const { follow, get, put, wake } = yield* session;
        yield* follow("test", once({ when: tickets.select(({ t }) => ({ id: t.id })) }, reserve));
        yield* wake;
        expect(calls).toEqual([]);
        yield* put("one");
        yield* put("two");
        yield* wake;
        yield* wake;
        expect(reservations()).toBe(1);
        expect(calls.map(({ request }) => request.name)).toEqual(["reserve", "save"]);
        expect((yield* get())?.reservation).toBe("reserved-book");
    })
);

it.effect("a failed result transaction cannot leak the edit or its replacement listener", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, reservations, hook, lose } = yield* setup;
        const first = yield* Scope.fork(yield* Effect.scope);
        const { follow, get, wake } = yield* Scope.provide(session, first);
        yield* follow("test", reservation);
        const original = yield* get();
        hook(
            Effect.sync(() => {
                if (calls.length === 2 && calls[1]?.request.name === "save") lose();
            })
        );
        yield* wake;
        expect(calls.map(({ request }) => request.name)).toEqual(["reserve", "save"]);
        expect(yield* get()).toEqual(original);
        yield* Scope.close(first, Exit.void);
        yield* TestClock.adjust(60_000);
        const restored = yield* session;
        yield* restored.wake;
        expect(calls.filter(({ request }) => request.name === "reserve")).toHaveLength(1);
        expect(reservations()).toBe(1);
        expect(calls.filter(({ request }) => request.name === "save")).toEqual([calls[1], calls[1]]);
        expect((yield* restored.get())?.reservation).toBe("reserved-book");
        yield* restored.wake;
        expect(calls.filter(({ request }) => request.name === "notify")).toHaveLength(1);
    })
);

it.effect("the result receiver still needs permission after the primary action commits", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, reservations, revokeSave, lose } = yield* setup;
        const { follow, get, wake } = yield* session;
        yield* follow("test", reservation);
        const original = yield* get();
        lose();
        yield* wake;
        revokeSave();
        yield* TestClock.adjust(1000);
        yield* wake;
        yield* TestClock.adjust(60_000);
        yield* wake;
        expect(reservations()).toBe(1);
        expect(calls.map(({ request }) => request.name)).toEqual(["reserve", "reserve", "save"]);
        expect(yield* get()).toEqual(original);
    })
);

it.effect("replacing a listener after a lost receipt retires the result receiver too", ({ expect }) =>
    Effect.gen(function* () {
        const { session, calls, reservations, lose } = yield* setup;
        const { follow, replace, get, wake } = yield* session;
        yield* follow("test", reservation);
        lose();
        yield* wake;
        expect(reservations()).toBe(1);
        yield* replace(delayed("replacement", 100));
        const replacement = yield* get();
        yield* TestClock.adjust(2000);
        yield* wake;
        expect(yield* get()).toEqual(replacement);
        expect(calls.map(({ user, request }) => [user, request.name])).toEqual([
            ["alice", "reserve"],
            ["bob", "notify"],
        ]);
    })
);

it.effect(
    "a malformed, forged or nonlocal result receiver cannot displace an installed listener",
    ({ expect }) =>
        Effect.gen(function* () {
            const { session, calls } = yield* setup;
            const { follow, replace, get, wake } = yield* session;
            yield* follow("test", delayed("original", 0));
            const original = yield* get();
            for (const invalid of [
                { ...reservation, onResult: { actionType: "absent" } },
                { ...reservation, onResult: { actionType: "save" } },
                { ...reservation, onResult: { actionType: "save", parameters: { id: 123 } } },
                {
                    ...reservation,
                    onResult: { actionType: "save", parameters: { id: "test", result: "forged" } },
                },
                { ...reservation, onResult: { actionType: "externalSave", parameters: { id: "test" } } },
                { ...delayed("void", 0), onResult: reservation.onResult },
            ]) {
                expect(yield* Effect.isFailure(replace(invalid))).toBe(true);
                expect(yield* get()).toEqual(original);
            }
            yield* wake;
            expect(calls).toMatchObject([{ user: "alice", request: { parameters: { ticket: "original" } } }]);
        })
);
