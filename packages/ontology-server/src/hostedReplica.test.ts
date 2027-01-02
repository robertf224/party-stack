import { readObjects } from "@party-stack/ontology-backend";
import { trackActions } from "@party-stack/ontology-backend/protocol";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import {
    cachedProxy,
    implementOntology,
    exportedOntology,
    provide,
    proxy,
    replica,
    schema as s,
} from "@party-stack/ontology-spec";
import {
    user as currentUser,
    eq,
    field,
    selectField,
    sub,
    literal,
} from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { test } from "vite-plus/test";
import { expect } from "vite-plus/test";
import { makeOntologyServer } from "./routing.js";
import { makeOntologyLocalClient } from "./rpcLocal.js";

const id = s.string();
const notes = s.ontology({
    id: "notes",
    user: id,
    objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id, owner: id } }) },
    actionTypes: ({ createObject }) => ({
        post: s.actionType({
            parameters: { id, owner: id },
            program: (args) => [createObject("Note", args)],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("mine", {
                    from: { source: { objectType: "Note" }, binding: "n" },
                    where: eq(field("n", "owner"), currentUser()),
                    select: [selectField("id", field("n", "id"))],
                }),
            ],
        },
        actions: [
            {
                actionType: "post",
                check: literal(true),
                bind: [{ parameter: "owner", expression: currentUser() }],
            },
        ],
    },
});
const surface = { objectTypes: { Note: ["id"] }, actionTypes: ["post"] } as const;
const published = exportedOntology(notes, surface);
const upstream = implementOntology(notes, { exports: surface });
const rows = objectSubset("Note");
const invocation = { id: "write", name: "post", parameters: { id: "private" } };

test(
    "only an explicit per-user intermediate replica exposes selected child sessions, never shared outbox administration",
    () =>
        Effect.runPromise(
            Effect.gen(function* () {
                const host = yield* makeHost();
                for (const [name, implementation] of [
                    ["proxy", proxy(published)],
                    ["cached", cachedProxy(published)],
                    ["parent", replica(published)],
                ] as const) {
                    const graph = build(provide(implementation, { upstream }));
                    yield* host.deploy(name, graph);
                    const binding = yield* host.bind(name, published);
                    const client = Effect.fnUntraced(function* (user: string, enableRealtime = true) {
                        const server = yield* makeOntologyServer({
                            enableRealtime,
                            bind: () => binding.get({ user }),
                        });
                        return (yield* (yield* makeOntologyLocalClient(server)).ontology()).backend;
                    });
                    const alice = yield* client("alice");
                    const bob = yield* client("bob");
                    if (name !== "parent") {
                        expect(alice.speculative).toBeUndefined();
                        yield* alice.applyAction(invocation);
                        expect((yield* readObjects(alice, rows)).rows.map((r) => r.value)).toEqual([
                            { id: "private" },
                        ]);
                        expect((yield* readObjects(bob, rows)).rows).toEqual([]);
                        continue;
                    }
                    expect((yield* client("alice", false)).speculative).toBeUndefined();
                    expect(
                        (yield* binding.get({ user: "alice" })).backend.speculative?.outbox
                    ).toBeUndefined();
                    expect(alice.sourceId).not.toBe(bob.sourceId);
                    expect(alice.speculative?.outbox).toBeUndefined();
                    const session = yield* alice.speculative!.openClient();
                    const view = { generation: 1, query: trackActions(objectDocument(rows), ["write"]) };
                    yield* alice.speculative!.submit({
                        session,
                        sequence: 1,
                        invocation,
                        optimistic: false,
                        view,
                    });
                    const snapshot = yield* alice.speculative!.read(session, view, "replica");
                    expect(snapshot.client.client).toEqual(session.client);
                    const delivery = yield* alice.liveQuery!(view.query, {
                        delivery: { client: { session, generation: view.generation } },
                    });
                    const end = yield* Stream.runHead(Stream.filter(delivery.frames, (f) => !!f.end));
                    if (end._tag !== "Some") throw new Error("Expected a coherent selected delivery");
                    yield* delivery.acknowledge(end.value);
                    expect(yield* Effect.isFailure(bob.speculative!.read(session, view))).toBe(true);
                    const other = yield* bob.speculative!.read(
                        yield* bob.speculative!.openClient(),
                        view,
                        "replica"
                    );
                    expect(other.state.pending).toEqual([]);
                    expect(other.state.completed).toEqual([]);
                    expect(other.state.objects.flatMap((o) => o.base)).toEqual([]);
                    expect(other.state.objects.flatMap((o) => o.overrides)).toEqual([]);
                    yield* Effect.gen(function* () {
                        while (!(yield* readObjects(alice, rows)).rows.length) yield* Effect.sleep(10);
                    }).pipe(Effect.timeout("3 seconds"));
                    expect((yield* readObjects(alice, rows)).rows.map((r) => r.value)).toEqual([
                        { id: "private" },
                    ]);
                    expect((yield* readObjects(bob, rows)).rows).toEqual([]);
                }
            }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
        ),
    15000
);
