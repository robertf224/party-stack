import { it } from "@effect/vitest";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { defineModule, exportedOntology, provide, schema as s } from "@party-stack/ontology-spec";
import { context, field, eq, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { build, generateMigration } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer, Stream, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { makeHost } from "./index.js";

const principal = { tenant: "a", user: "alice" };
const notes = s.ontology({
    id: "notes",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }), partition: [["tenant"], ["user"]] },
    objectTypes: {
        Note: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), title: s.string(), owner: s.string(), internal: s.string() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        post: s.actionType({
            parameters: { id: s.string(), title: s.string(), owner: s.string() },
            program: ({ id, title, owner }) => [
                createObject("Note", { id, title, owner, internal: "private payload" }),
            ],
        }),
        destroy: s.actionType({ parameters: {} }),
    }),
    policy: {
        objects: {
            select: [
                sub("all", {
                    from: { source: { objectType: "Note" }, binding: "n" },
                    where: eq(field("n", "owner"), context("user")),
                    select: ["id", "title", "owner", "internal"].map((name) =>
                        selectField(name, field("n", name))
                    ),
                }),
            ],
        },
        actions: [
            {
                actionType: "post",
                check: literal(true),
                bind: [{ parameter: "owner", expression: context("user") }],
            },
            { actionType: "destroy", check: literal(true) },
        ],
    },
});
const exports = { objectTypes: { Note: ["id", "title"] }, actionTypes: ["post"] } as const;
const module = defineModule({ ontology: notes, exports, key: ["tenant"] });
const api = exportedOntology(notes, exports);
const graph = build(module);
const request = { id: "same", name: "post", parameters: { id: "1", title: "first" } };
const rows = objectSubset("Note");
const memory = Runtimes.layer(MemoryRuntime.layer);
const allow = () => Effect.succeed(true);

it.live(
    "keeps private fields and bound inputs out of the definition, queries, change feed and live frames",
    () =>
        Effect.gen(function* () {
            let revoked = false;
            const host = yield* makeHost({ authorize: () => Effect.succeed(!revoked) });
            yield* host.deploy("writing", graph);
            expect(yield* Effect.isFailure(host.bind("writing", notes))).toBe(true);
            const binding = yield* host.bind("writing", api);
            const alice = yield* binding.get(principal);
            expect(alice.ir.objectTypes[0]!.properties.map((p) => p.name)).toEqual(["id", "title"]);
            expect(alice.ir.actionTypes.map((a) => a.name)).toEqual(["post"]);
            expect(alice.ir.actionTypes[0]!.parameters.map((p) => p.name)).toEqual(["id", "title"]);
            expect(JSON.stringify(alice.ir)).not.toMatch(/private payload|internal|destroy/);
            expect(Reflect.set(alice.context, "user", "other")).toBe(false);
            expect(Reflect.set(alice.ir.objectTypes[0]!.properties[1]!, "name", "internal")).toBe(false);
            expect(alice.backend).not.toHaveProperty("storage");
            expect(alice.backend.speculative).toBeUndefined();
            expect(yield* Effect.isFailure(alice.backend.applyAction({ ...request, name: "destroy" }))).toBe(
                true
            );
            expect((yield* alice.backend.applyAction(request)).outcome).toBe("committed");
            const row = { id: "1", title: "first" };
            expect((yield* alice.backend.query(rows)).rows).toEqual([{ key: "1", value: row }]);
            const selection = objectDocument(rows);
            const snapshot = yield* alice.backend.query(selection);
            expect(JSON.stringify(snapshot)).not.toContain("private payload");
            const changes = yield* alice.backend.changes!.pull({});
            expect(JSON.stringify(changes)).toContain("first");
            expect(JSON.stringify(changes)).not.toMatch(/private payload|internal|alice/);
            const stream = yield* alice.backend.liveQuery!(selection, { delivery: {} });
            const frame = yield* Stream.runHead(stream.frames).pipe(Effect.timeout("3 seconds"));
            expect(JSON.stringify(frame)).toContain("first");
            expect(JSON.stringify(frame)).not.toMatch(/private payload|internal/);
            const bob = yield* binding.get({ ...principal, user: "bob" });
            expect((yield* bob.backend.query(rows)).rows).toEqual([]);
            expect(
                yield* Effect.isFailure(
                    bob.backend.query({
                        select: [
                            sub("data", {
                                from: { source: { objectType: "Note" }, binding: "n" },
                                select: [selectField("x", field("n", "internal"))],
                            }),
                        ],
                    })
                )
            ).toBe(true);
            revoked = true;
            expect(yield* Effect.isFailure(alice.backend.changes!.pull({}))).toBe(true);
            expect(yield* Effect.isFailure(alice.backend.query(rows))).toBe(true);
            expect(yield* Effect.isFailure(binding.get(principal))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory))
);

it.effect(
    "validates parameters before activation, shares concurrent opens, isolates storage and scopes",
    () =>
        Effect.gen(function* () {
            let opens = 0;
            const tracked = Runtimes.layer(
                Layer.effect(
                    Runtime,
                    MemoryRuntime.make().pipe(
                        Effect.tap(() =>
                            Effect.sync(() => {
                                opens++;
                            })
                        )
                    )
                )
            );
            yield* Effect.gen(function* () {
                const host = yield* makeHost({
                    authorize: ({ params }) => Effect.succeed(params.document !== "denied"),
                });
                const params = { document: s.string() };
                const release = build({ ...module, params });
                yield* host.deploy("editing", release);
                const binding = yield* host.bind("editing", { ontology: api, params });
                expect(opens).toBe(1);
                // @ts-expect-error This selector is required by the import.
                expect(yield* Effect.isFailure(binding.get(principal))).toBe(true);
                // @ts-expect-error Selector type must agree with the contract.
                expect(yield* Effect.isFailure(binding.get(principal, { document: 42 }))).toBe(true);
                expect(yield* Effect.isFailure(binding.get(principal, { document: "denied" }))).toBe(true);
                expect(opens).toBe(1);
                const alpha = { document: "one" };
                const all = yield* Effect.all(
                    Array.from({ length: 12 }, () => binding.get(principal, alpha)),
                    { concurrency: "unbounded" }
                );
                expect(opens).toBe(2);
                yield* all[0]!.backend.applyAction(request);
                expect((yield* all[11]!.backend.query(rows)).rows).toHaveLength(1);
                const otherDoc = yield* binding.get(principal, { document: "two" });
                const otherTenant = yield* binding.get({ ...principal, tenant: "b" }, alpha);
                expect((yield* otherDoc.backend.query(rows)).rows).toEqual([]);
                expect((yield* otherTenant.backend.query(rows)).rows).toEqual([]);
                expect(otherTenant.backend.sourceId).not.toBe(all[0]!.backend.sourceId);
                const closed = yield* Effect.scoped(binding.get(principal, alpha));
                expect(yield* Effect.isFailure(closed.backend.query(rows))).toBe(true);
                expect(opens).toBe(4);
            }).pipe(Effect.scoped, Effect.provide(tracked));
        })
);

it.effect("rolls compatible updates through a stable binding, rejects stale operations and key changes", () =>
    Effect.gen(function* () {
        const host = yield* makeHost({ authorize: allow });
        const digest = yield* host.publish(graph);
        expect(yield* Effect.isFailure(host.bind("writing", api))).toBe(true);
        const first = yield* host.deploy("writing", digest, { expected: null });
        expect(first).toMatchObject({ changed: true, generation: 1 });
        expect((yield* host.deploy("writing", digest)).changed).toBe(false);
        const binding = yield* host.bind("writing", api);
        const old = yield* binding.get(principal);
        yield* old.backend.applyAction(request);
        expect(yield* Effect.isFailure(host.deploy("writing", build({ ...module, key: ["user"] })))).toBe(
            true
        );
        const ontology = { ...notes, description: "updated" };
        expect(yield* Effect.isFailure(host.deploy("writing", build({ ...module, ontology })))).toBe(true);
        expect((yield* old.backend.query(rows)).rows).toHaveLength(1);
        const next = build({ ...module, ontology, migrations: [generateMigration(notes, ontology)] });
        expect(yield* Effect.isFailure(host.deploy("writing", next, { expected: 42 }))).toBe(true);
        const receipt = yield* host.deploy("writing", next, { expected: first.generation });
        expect(receipt.generation).toBe(2);
        expect(yield* Effect.isFailure(old.backend.applyAction({ ...request, id: "obsolete" }))).toBe(true);
        const current = yield* binding.get(principal);
        expect(current.ir.description).toBe("updated");
        expect((yield* current.backend.query(rows)).rows).toHaveLength(1);
        expect(yield* Effect.isFailure(old.backend.query(rows))).toBe(true);
    }).pipe(Effect.provide(memory))
);

it.effect("deployment drains in-flight reads and cuts over under uninterrupted new demand", () =>
    Effect.gen(function* () {
        let busy = false;
        const host = yield* makeHost({
            authorize: () => (busy ? Effect.as(Effect.sleep(5), true) : allow()),
        });
        yield* host.deploy("notes", graph);
        const binding = yield* host.bind("notes", api);
        const old = yield* binding.get(principal);
        const ontology = { ...notes, description: "new" };
        const release = yield* host.publish(
            build({ ...module, ontology, migrations: [generateMigration(notes, ontology)] })
        );
        busy = true;
        const versions = new Set<string>();
        // Three staggered streams. Without a stop on new entrants at least
        // one reader always holds a lock, even though every request is finite.
        const streams = yield* Effect.forEach([0, 2, 4], (delay) =>
            Effect.forkScoped(
                Effect.sleep(delay).pipe(
                    Effect.andThen(
                        Effect.forever(
                            Effect.scoped(
                                binding.get(principal).pipe(
                                    Effect.tap(({ ir }) =>
                                        Effect.sync(() => {
                                            versions.add(ir.description ?? "old");
                                        })
                                    )
                                )
                            )
                        )
                    )
                )
            )
        );
        yield* TestClock.adjust(7);
        const rollout = yield* Effect.forkScoped(host.deploy("notes", release, { expected: 1 }));
        yield* TestClock.adjust(2);
        expect(rollout.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(50);
        expect(rollout.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(rollout)).generation).toBe(2);
        expect(versions).toEqual(new Set(["old", "new"]));
        expect(yield* Effect.isFailure(old.backend.query(rows))).toBe(true);
        yield* Effect.forEach(streams, Fiber.interrupt);
    }).pipe(Effect.provide(memory))
);

it.effect("the same authority rechecks function access per principal and snapshots the caller", () =>
    Effect.gen(function* () {
        const ontology = s.ontology({
            id: "team",
            context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
            functions: { report: s.functionSignature({ parameters: {}, returnType: s.string() }) },
            policy: {
                objects: { select: [] },
                functions: [{ function: "report", check: eq(context("user"), literal("alice")) }],
            },
        });
        const graph = build(
            defineModule({
                ontology,
                key: ["tenant"],
                functions: { report: { external: "report", version: "1" } },
            })
        );
        let calls = 0;
        const host = yield* makeHost({
            authorize: allow,
            functions: {
                externalFunctions: {
                    report: {
                        version: "1",
                        run: () =>
                            Effect.sync(() => {
                                calls++;
                                return "private";
                            }),
                    },
                },
            },
        });
        yield* host.deploy("team", graph);
        const team = yield* host.bind("team", ontology);
        const caller = { ...principal };
        const first = yield* team.get(caller);
        caller.user = "bob";
        const second = yield* team.get(caller);
        expect(first.context.user).toBe("alice");
        expect(first.ir.functions.map((f) => f.name)).toEqual(["report"]);
        expect(second.ir.functions).toEqual([]);
        expect(yield* Effect.isFailure(second.backend.executeFunction("report", {}))).toBe(true);
        expect(yield* first.backend.executeFunction("report", {})).toBe("private");
        expect(calls).toBe(1);
        const unexpected = { ...principal, extra: true };
        expect(yield* Effect.isFailure(team.get(unexpected))).toBe(true);
    }).pipe(Effect.provide(memory))
);

it.effect("rejects new graphs before replacing a working head when a dependency cannot be deployed", () =>
    Effect.gen(function* () {
        const host = yield* makeHost({ authorize: allow });
        yield* host.deploy("writing", graph, { expected: null });
        const binding = yield* host.bind("writing", api);
        const active = yield* binding.get(principal);
        const anonymous = s.ontology({});
        const anonymousGraph = build(
            provide(defineModule({ ...module, imports: { other: anonymous } }), {
                other: defineModule({ ontology: anonymous }),
            })
        );
        expect(yield* Effect.isFailure(host.publish(anonymousGraph))).toBe(true);
        const other = s.ontology({ id: "other" });
        const unresolved = build(
            provide(defineModule({ ...module, imports: { other } }), {
                other: defineModule({ ontology: other, provider: { name: "absent", version: "1" } }),
            })
        );
        const id = yield* host.publish(unresolved);
        expect(yield* Effect.isFailure(host.deploy("writing", id, { expected: 1 }))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("writing", graph, { expected: null }))).toBe(true);
        expect(yield* host.current("writing")).toMatchObject({ generation: 1, release: graph.id });
        expect((yield* active.backend.applyAction(request)).outcome).toBe("committed");
    }).pipe(Effect.provide(memory))
);

it.effect("malformed untyped callers never reach admission, even with an empty context contract", () =>
    Effect.gen(function* () {
        let checks = 0;
        const host = yield* makeHost({
            authorize: () =>
                Effect.sync(() => {
                    checks++;
                    return true;
                }),
        });
        const welcome = s.ontology({ id: "welcome" });
        yield* host.deploy("site", build(defineModule({ ontology: welcome })));
        const site = yield* host.bind("site", welcome);
        for (const caller of [[], false, 42, null, new Map(), new Date(), undefined]) {
            expect(
                yield* Effect.result(site.get(caller as unknown as Record<string, unknown>))
            ).toMatchObject({
                _tag: "Failure",
                failure: { operation: "context" },
            });
        }
        expect(checks).toBe(0);
        expect((yield* site.get({})).context).toEqual({});
    }).pipe(Effect.provide(memory))
);
