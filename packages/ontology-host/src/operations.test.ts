import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { provide } from "@party-stack/ontology-spec";
import { type StateActionContext, implementOntology, schema as s, egress } from "@party-stack/ontology-spec";
import { deleteObject } from "@party-stack/ontology-spec/program";
import {
    eq,
    field,
    user,
    sub,
    selectField,
    literal,
    or,
    and,
    exists,
} from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph, decodeGraph, guestAction } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";
import type { Encrypted } from "@party-stack/ontology-spec/values";

const runtime = Platform.layer(MemoryRuntime.layer);
const svc = "relay";
const caller = eq(user(), literal("alice"));
const relay = eq(user(), literal(svc));
const allowed = and(
    relay,
    exists({ from: { source: { objectType: "Account" }, binding: "a" }, where: eq(field("a", "id"), user()) })
);
const fields = (type: string, names: string[], where = relay, name = type) =>
    sub(name, {
        from: { source: { objectType: type }, binding: "o" },
        where,
        select: names.map((n) => selectField(n, field("o", n))),
    });
const id = s.string();
const ir = s.ontology({
    id: "vault",
    user: s.string(),
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: { id, owner: s.string(), data: s.encrypted(s.string()) },
        }),
        Account: s.objectType({ primaryKey: "id", properties: { id } }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({ parameters: { id }, program: (args) => [createObject("Account", args)] }),
        drop: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        save: s.actionType({ parameters: { id, value: s.string() }, returnType: s.string() }),
        relay: s.actionType({ parameters: { id }, returnType: s.string() }),
        fake: s.actionType({ parameters: { id }, returnType: s.string() }),
        wait: s.actionType({ parameters: { id }, returnType: s.boolean() }),
    }),
    policy: {
        objects: { select: [fields("Account", ["id"]), fields("Entry", ["id", "owner"], caller)] },
        actions: [
            { actionType: "enroll", check: relay },
            { actionType: "drop", check: relay },
            ...["save", "relay", "fake", "wait"].map((actionType) => ({
                actionType,
                check: or(caller, allowed),
                additionalObjects: { select: [fields("Entry", ["id", "owner", "data"], allowed, "All")] },
            })),
        ],
    },
});
const imp = egress("https://messages.example", { methods: ["POST"], pathPrefix: "/messages" });
const graph = decodeGraph(
    encodeGraph(
        build(
            provide(
                implementOntology(ir, {
                    actionTypes: {
                        save: { javascript: "code", mode: "atomic", runAs: svc },
                        relay: {
                            javascript: "code",
                            mode: "effect",
                            imports: { out: s.egressReference() },
                            runAs: svc,
                        },
                        fake: { javascript: "code", mode: "effect", runAs: svc },
                        wait: { javascript: "code", mode: "effect", runAs: svc },
                    },
                }),
                { out: imp }
            )
        )
    )
);
const launch = Effect.fnUntraced(function* () {
    const traffic: unknown[] = [];
    const loaded = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const network = {
        allow: [imp],
        version: "1",
        fetch: (request: Request) =>
            Effect.gen(function* () {
                traffic.push(yield* Effect.promise(() => request.text()));
                return new Response("ok");
            }),
    };
    let calls = 0;
    let forged: Encrypted<string> | undefined;
    let stale: StateActionContext | undefined;
    const host = yield* authenticatedHost({
        loadJavaScript: () =>
            Effect.succeed({
                save: guestAction(async ({ id, value }, ctx) => {
                    if (id === "park") await ctx.waitFor(async () => true, { timeoutMs: 10 });
                    calls++;
                    const data = await ctx.encrypted.encrypt(value as string);
                    forged = data;
                    stale = ctx;
                    await ctx.transaction((tx) => tx.put("Entry", { id, data, owner: ctx.invokedBy }));
                    return ctx.user;
                }),
                relay: guestAction(async ({ id }, ctx) => {
                    if (ctx.user !== svc) throw new Error("Expected the relay service user.");
                    const row = await ctx.transaction((tx) => tx.get("Entry", id as string));
                    const text = await ctx.encrypted.decrypt(row!.data as Encrypted<string>);
                    if (id === "contended") {
                        // This is an optimistic read set. No storage transaction
                        // can be held while the call is in flight.
                        return ctx.transaction(async (tx) => {
                            await tx.get("Entry", id);
                            const sent = await (
                                await ctx.egress.open(ctx.env.out!)
                            ).fetch("/messages", {
                                method: "POST",
                                body: text,
                            });
                            await Effect.runPromise(Deferred.succeed(loaded, undefined));
                            await Effect.runPromise(Deferred.await(resume));
                            await tx.delete("Entry", id);
                            return sent.text();
                        });
                    }
                    if (id === "paused") {
                        await Effect.runPromise(Deferred.succeed(loaded, undefined));
                        await Effect.runPromise(Deferred.await(resume));
                    }
                    return (
                        await (
                            await ctx.egress.open(ctx.env.out!)
                        ).fetch("/messages", { method: "POST", body: text })
                    ).text();
                }),
                wait: guestAction(({ id }, ctx) =>
                    ctx.waitFor(
                        async (state) => {
                            const row = await state.get("Entry", "entry");
                            if (id === "both") return !!row && (await state.query("Account", {})).length > 0;
                            if (id === "before") {
                                await Effect.runPromise(Deferred.succeed(loaded, undefined));
                                await Effect.runPromise(Deferred.await(resume));
                            }
                            if (!row) await Effect.runPromise(Deferred.succeed(loaded, undefined));
                            return !!row;
                        },
                        { timeoutMs: 100 }
                    )
                ),
                fake: guestAction(async (_, ctx) => ctx.encrypted.decrypt(forged!)),
            }),
    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
    return { host, traffic, loaded, resume, calls: () => calls, stale: () => stale! };
});
const asRelay = session(svc);
const install = Effect.gen(function* () {
    const test = yield* launch();
    const { host } = test;
    const plan = yield* host.plan("vault", graph, asRelay);
    yield* host.deploy(plan, asRelay);
    const binding = yield* host.bind("vault", ir);
    const service = (yield* binding.get({ user: svc })).backend;
    const alice = (yield* binding.get({ user: "alice" })).backend;
    const bob = (yield* binding.get({ user: "bob" })).backend;
    yield* service.applyAction({ name: "enroll", id: "enroll", parameters: { id: svc } });
    return { ...test, plan, service, alice, bob };
});
const save = { name: "save", id: "1", parameters: { id: "entry", value: "private body" } };
const forward = { name: "relay", id: "2", parameters: { id: "entry" } };

it.effect("an installation cannot choose an account the installer never authenticated as", ({ expect }) =>
    Effect.gen(function* () {
        const { host } = yield* launch();
        expect(yield* Effect.isFailure(host.plan("vault", graph, session("alice")))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("vault", graph, session("alice")))).toBe(true);
        expect(yield* Effect.isFailure(host.current("vault"))).toBe(true);
    }).pipe(Effect.provide(runtime))
);
it.effect(
    "a reviewed actor reads encrypted values through action policy, with independent caller and service authority",
    ({ expect }) =>
        Effect.gen(function* () {
            const { alice, bob, service, plan, traffic, stale, calls } = yield* install;
            expect(plan.nodes[0]!.actionTypes?.relay).toMatchObject({
                kind: "javascript",
                mode: "effect",
                runAs: svc,
                imports: { out: { kind: "egressReference" } },
                owner: ir.id,
            });
            expect(yield* Effect.isFailure(bob.applyAction(save))).toBe(true);
            const result = yield* alice.applyAction(save);
            expect(result.result).toBe(svc);
            expect(yield* alice.applyAction(save)).toEqual(result);
            expect(calls()).toBe(1);
            const entries = yield* readObjects(alice, objectSubset("Entry"));
            expect(entries.rows.map((r) => r.value)).toEqual([{ id: "entry", owner: "alice" }]);
            expect(yield* Effect.isFailure(alice.applyAction({ ...forward, name: "fake" }))).toBe(true);
            expect((yield* alice.applyAction(forward)).result).toBe("ok");
            expect(yield* Effect.isFailure(bob.applyAction(forward))).toBe(true);
            expect(yield* Effect.isFailure(Effect.tryPromise(() => stale().now()))).toBe(true);
            yield* service.applyAction({ name: "drop", id: "drop", parameters: { account: svc } });
            expect(yield* Effect.isFailure(alice.applyAction({ ...forward, id: "3" }))).toBe(true);
            expect(traffic).toEqual(["private body"]);
        }).pipe(Effect.provide(runtime))
);

it.effect("revoking the service after decryption prevents a new outbound request", ({ expect }) =>
    Effect.gen(function* () {
        const { alice, service, traffic, loaded, resume } = yield* install;
        yield* alice.applyAction({ ...save, parameters: { ...save.parameters, id: "paused" } });
        const call = yield* alice
            .applyAction({ ...forward, parameters: { id: "paused" } })
            .pipe(Effect.isFailure, Effect.forkScoped);
        yield* Deferred.await(loaded);
        yield* service.applyAction({ name: "drop", id: "drop", parameters: { account: svc } });
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(call)).toBe(true);
        expect(traffic).toEqual([]);
    }).pipe(Effect.provide(runtime))
);

it.effect("a transaction conflict after sending a request never retries the handler", ({ expect }) =>
    Effect.gen(function* () {
        const { alice, traffic, loaded, resume } = yield* install;
        const parameters = { id: "contended" };
        yield* alice.applyAction({ ...save, parameters: { ...parameters, value: "first" } });
        const pending = yield* alice
            .applyAction({ ...forward, parameters })
            .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(loaded);
        yield* alice.applyAction({ ...save, id: "new", parameters: { ...parameters, value: "second" } });
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
            kind: "Conflict",
            actionOutcome: "unknown",
            retryable: false,
        });
        expect(traffic).toEqual(["first"]);
        expect((yield* readObjects(alice, objectSubset("Entry"))).rows.map((row) => row.value)).toEqual([
            { id: "contended", owner: "alice" },
        ]);
    }).pipe(Effect.provide(runtime))
);

const wait = (id: string) => ({ name: "wait", id, parameters: { id } });
it.effect(
    "effect decisions compare the read set after registering and take no locks while parked",
    ({ expect }) =>
        Effect.gen(function* () {
            const { alice, loaded, resume } = yield* install;
            const pending = yield* Effect.forkScoped(alice.applyAction(wait("before")));
            yield* Deferred.await(loaded);
            // The change commits after a negative read, before wait registration.
            yield* alice.applyAction(save);
            yield* Deferred.succeed(resume, undefined);
            expect((yield* Fiber.join(pending)).result).toBe(true);
            expect((yield* alice.applyAction(wait("both"))).result).toBe(true);
        }).pipe(Effect.provide(runtime))
);

it.effect("the same operation cannot wait inside an atomic receipt or beyond its bound", ({ expect }) =>
    Effect.gen(function* () {
        const { alice, loaded } = yield* install;
        expect(
            yield* Effect.isFailure(
                alice.applyAction({ ...save, parameters: { ...save.parameters, id: "park" } })
            )
        ).toBe(true);
        const pending = yield* Effect.forkScoped(alice.applyAction(wait("expired")));
        yield* Deferred.await(loaded);
        yield* TestClock.adjust(101);
        expect((yield* Fiber.join(pending)).result).toBe(false);
    }).pipe(Effect.provide(runtime))
);

it.effect(
    "a pending read notices revocation in another object type before returning any data",
    ({ expect }) =>
        Effect.gen(function* () {
            const { alice, service, loaded } = yield* install;
            const pending = yield* Effect.forkScoped(Effect.isFailure(alice.applyAction(wait("revoke"))));
            yield* Deferred.await(loaded);
            yield* service.applyAction({ name: "drop", id: "drop", parameters: { account: svc } });
            expect(yield* Fiber.join(pending)).toBe(true);
        }).pipe(Effect.provide(runtime))
);
