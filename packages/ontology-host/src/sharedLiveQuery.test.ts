import { it } from "@effect/vitest";
import { BackendError } from "@party-stack/ontology-backend";
import { liveQuery, materializeQuery, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s, Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { vi } from "vite-plus/test";
import { projectOntologyBackend } from "./authorization.js";

const grant = (where?: ReturnType<typeof q.eq>, fields = ["id", "owner"]) =>
    q.sub("tasks", {
        from: { source: { objectType: "Task" }, binding: "t" },
        where,
        select: fields.map((k) => q.selectField(k, q.field("t", k))),
    });
const ir = s.ontology({
    id: "sharing",
    user: s.string(),
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), owner: s.string() } }),
    },
    policy: { objects: { select: [grant()] } },
});
const doc = objectDocument(objectSubset("Task"));
const setup = Effect.fnUntraced(function* (schema: OntologyIR = ir) {
    const owner = yield* ownedFixture({
        namespace: "sharing",
        ir: schema,
        tables: yield* Memory.make(),
    });
    const revoked = new Set<string>();
    const guards = new Map<string, Effect.Effect<void>>();
    const open = Effect.fnUntraced(function* (
        user: string,
        document = doc,
        inputs?: Record<string, unknown>
    ) {
        const check = Effect.suspend(() =>
            revoked.has(user)
                ? Effect.fail(
                      new BackendError({
                          kind: "Forbidden",
                          operation: "test",
                          retryable: false,
                          message: "Ended",
                      })
                  )
                : Effect.void
        );
        const view = yield* projectOntologyBackend(
            {
                ir: schema,
                context: { user },
                backend: owner,
                guard: {
                    user,
                    check,
                    run: (work) =>
                        Effect.andThen(
                            Effect.suspend(() => guards.get(user) ?? Effect.void),
                            Effect.andThen(check, work)
                        ),
                },
            },
            "owned"
        );
        const scope = yield* Scope.fork(yield* Effect.scope);
        const frames = yield* Scope.provide(
            Stream.toPull(materializeQuery(liveQuery(view.backend, view.ir, document, { inputs }))),
            scope
        );
        return {
            read: Effect.map(frames, ([v]) => v!.rows as Array<{ value: { id: string; owner?: string } }>),
            close: Scope.close(scope, Exit.void),
        };
    });
    const set = (name: string, id = "a") =>
        owner.storage.transaction((tx) => tx.put("Task", { id, owner: name }));
    const reads = vi.spyOn(owner.storage, "read");
    const watches = vi.spyOn(owner.storage, "observeWrites");
    return { open, set, revoked, reads, watches, owner, guards };
});

it.effect(
    "one live reducer for equivalent grants, independent cursors, borrowed results and lifetimes",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, set, reads, watches } = yield* setup();
            yield* set("x");
            const a = yield* open("alice");
            const b = yield* open("bob");
            const [row] = yield* a.read;
            row!.value.owner = "poison";
            expect(yield* b.read).toEqual([{ value: { id: "a", owner: "x" } }]);
            expect(reads).toHaveBeenCalledTimes(1);
            expect(watches).toHaveBeenCalledTimes(1);
            yield* set("y");
            yield* a.read;
            yield* set("z", "b");
            yield* a.read;
            expect(yield* b.read).toEqual([
                { value: { id: "a", owner: "y" } },
                { value: { id: "b", owner: "z" } },
            ]);
            expect(reads).toHaveBeenCalledTimes(3);
            yield* a.close;
            yield* set("fresh");
            // A new borrower has to incorporate pending writes before its first frame.
            const c = yield* open("cara");
            expect((yield* c.read)[0]?.value.owner).toBe("fresh");
            expect(yield* b.read).toEqual([
                { value: { id: "a", owner: "fresh" } },
                { value: { id: "b", owner: "z" } },
            ]);
            expect(reads).toHaveBeenCalledTimes(4);
            yield* b.close;
            yield* c.close;
            const d = yield* open("dan");
            yield* d.read;
            expect(watches).toHaveBeenCalledTimes(2);
            expect(reads).toHaveBeenCalledTimes(5);
        })
);

it.effect("revocation of a consumer never grants stale data or closes another session", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, revoked } = yield* setup();
        const a = yield* open("alice");
        const b = yield* open("bob");
        yield* a.read;
        yield* b.read;
        revoked.add("alice");
        yield* set("mine");
        expect((yield* Effect.exit(a.read))._tag).toBe("Failure");
        expect(yield* b.read).toEqual([{ value: { id: "a", owner: "mine" } }]);
        yield* set("current");
        expect((yield* b.read)[0]?.value.owner).toBe("current");
    })
);

it.effect("equal snapshots with different row grants never share a reducer", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, watches } = yield* setup({
            ...ir,
            policy: { objects: { select: [grant(q.eq(q.field("t", "owner"), q.user()))] } },
        });
        const a = yield* open("alice");
        const b = yield* open("bob");
        expect(yield* a.read).toEqual([]);
        expect(yield* b.read).toEqual([]);
        expect(watches).toHaveBeenCalledTimes(2);
        yield* set("alice");
        expect(yield* a.read).toEqual([{ value: { id: "a", owner: "alice" } }]);
        yield* set("bob");
        expect(yield* b.read).toEqual([{ value: { id: "a", owner: "bob" } }]);
        expect(yield* a.read).toEqual([]);
    })
);

it.effect(
    "a reader starting a pull during another snapshot sees the commit, even if no further write arrives",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, set, guards } = yield* setup();
            const a = yield* open("alice");
            const b = yield* open("bob");
            yield* a.read;
            yield* b.read;
            const reading = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            guards.set(
                "alice",
                Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            );
            yield* set("latest");
            const alice = yield* Effect.forkScoped(a.read);
            yield* Deferred.await(reading);
            const bob = yield* Effect.forkScoped(b.read, { startImmediately: true });
            yield* Effect.yieldNow;
            yield* Deferred.succeed(resume, undefined);
            expect(yield* Fiber.join(alice)).toEqual([{ value: { id: "a", owner: "latest" } }]);
            expect(yield* Fiber.join(bob)).toEqual([{ value: { id: "a", owner: "latest" } }]);
        })
);

it.effect("interrupting the reader that took a batch never strands the other readers", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, guards } = yield* setup();
        const a = yield* open("alice");
        const b = yield* open("bob");
        yield* a.read;
        yield* b.read;
        const reading = yield* Deferred.make<void>();
        guards.set("alice", Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)));
        yield* set("current");
        const alice = yield* Effect.forkScoped(a.read);
        yield* Deferred.await(reading);
        const bob = yield* Effect.forkScoped(b.read, { startImmediately: true });
        yield* Fiber.interrupt(alice);
        expect(yield* Fiber.join(bob)).toEqual([{ value: { id: "a", owner: "current" } }]);
    })
);

it.effect("independent masks never exchange snapshots while equal grants can share", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, watches } = yield* setup({
            ...ir,
            policy: {
                objects: {
                    select: [
                        q.selectCase({
                            branches: [{ condition: q.eq(q.user(), q.literal("alice")), select: [grant()] }],
                            else: [grant(undefined, ["id"])],
                        }),
                    ],
                },
            },
        });
        yield* set("secret");
        const a = yield* open("alice");
        const b = yield* open("bob");
        const c = yield* open("carol");
        expect(yield* a.read).toEqual([{ value: { id: "a", owner: "secret" } }]);
        expect(yield* b.read).toEqual([{ value: { id: "a" } }]);
        expect(yield* c.read).toEqual([{ value: { id: "a" } }]);
        expect(watches).toHaveBeenCalledTimes(2);
    })
);

it.effect("a query referencing user() stays isolated on a shared policy", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, watches } = yield* setup();
        yield* set("alice");
        yield* set("bob", "b");
        const mine = {
            ...doc,
            select: doc.select.map((s) =>
                s.kind !== "sub"
                    ? s
                    : {
                          ...s,
                          value: {
                              ...s.value,
                              query: {
                                  ...s.value.query,
                                  where: q.eq(q.field(s.value.query.from.binding, "owner"), q.user()),
                              },
                          },
                      }
            ),
        };
        const a = yield* open("alice", mine);
        const b = yield* open("bob", mine);
        expect(yield* a.read).toEqual([{ value: { id: "a", owner: "alice" } }]);
        expect(yield* b.read).toEqual([{ value: { id: "b", owner: "bob" } }]);
        expect(watches).toHaveBeenCalledTimes(2);
    })
);

it.effect("many concurrent readers take one snapshot and one update for a shared policy", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, watches, reads } = yield* setup();
        const group = yield* Effect.forEach(
            Array.from({ length: 32 }, (_, i) => "user-" + i),
            (user) => open(user)
        );
        const readAll = Effect.forEach(group, ({ read }) => read, { concurrency: "unbounded" });
        yield* readAll;
        yield* set("latest");
        for (const rows of yield* readAll) expect(rows).toEqual([{ value: { id: "a", owner: "latest" } }]);
        expect(watches).toHaveBeenCalledTimes(1);
        expect(reads).toHaveBeenCalledTimes(2);
    })
);

it.effect("the bound input values participate in the shared view identity", ({ expect }) =>
    Effect.gen(function* () {
        const { open, set, reads } = yield* setup();
        yield* set("alice");
        yield* set("bob", "b");
        const selected = {
            ...doc,
            inputs: [{ name: "target", displayName: "Target", type: Type.string({}) }],
            select: doc.select.map((s) =>
                s.kind !== "sub"
                    ? s
                    : {
                          ...s,
                          value: {
                              ...s.value,
                              query: {
                                  ...s.value.query,
                                  where: q.eq(
                                      q.field(s.value.query.from.binding, "owner"),
                                      q.input("target")
                                  ),
                              },
                          },
                      }
            ),
        };
        const a = yield* open("alice", selected, { target: "alice" });
        const b = yield* open("alice", selected, { target: "bob" });
        const c = yield* open("carol", selected, { target: "bob" });
        expect(yield* a.read).toEqual([{ value: { id: "a", owner: "alice" } }]);
        expect(yield* b.read).toEqual([{ value: { id: "b", owner: "bob" } }]);
        expect(yield* c.read).toEqual([{ value: { id: "b", owner: "bob" } }]);
        expect(reads).toHaveBeenCalledTimes(2);
    })
);

it.effect("a private sibling grant does not prevent sharing reads of a public type", ({ expect }) =>
    Effect.gen(function* () {
        const schema = s.ontology({
            id: "mixed",
            user: s.string(),
            objectTypes: {
                Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), owner: s.string() } }),
                Profile: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
            },
            policy: {
                objects: {
                    select: [
                        grant(),
                        q.sub("profiles", {
                            from: { source: { objectType: "Profile" }, binding: "p" },
                            where: q.eq(q.field("p", "id"), q.user()),
                            select: [q.selectField("id", q.field("p", "id"))],
                        }),
                    ],
                },
            },
        });
        const { open, set, reads } = yield* setup(schema);
        yield* set("team");
        const a = yield* open("alice");
        const b = yield* open("bob");
        expect(yield* a.read).toEqual([{ value: { id: "a", owner: "team" } }]);
        expect(yield* b.read).toEqual([{ value: { id: "a", owner: "team" } }]);
        expect(reads).toHaveBeenCalledTimes(1);
    })
);
