import { implementation, provide, replica, schema as s } from "@party-stack/ontology";
import { makeHost } from "@party-stack/ontology-host";
import { build } from "@party-stack/ontology/module";
import { queryBuilder } from "@party-stack/ontology/query";
import { workerClient } from "@party-stack/ontology/worker";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { inspect } from "./devtools.js";
import { serveWebAppPort } from "./shell.js";
import { connectPort } from "./index.js";
import type { BoundOntology } from "@party-stack/ontology-host";

const fields = { id: s.string(), text: s.string() };
const ir = s.ontology({
    id: "journal",
    objectTypes: { Note: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        record: s.actionType({ parameters: fields, program: (args) => [createObject("Note", args)] }),
    }),
});
type Journal = typeof ir.Type;
const notes = queryBuilder<Journal>().from({ note: "Note" });
const open = Effect.fnUntraced(function* () {
    const host = yield* makeHost();
    const graph = build(provide(replica(ir), { upstream: implementation({ ontology: ir }) }));
    const view = Effect.fnUntraced(function* (name: string) {
        yield* host.deploy(name, graph);
        const binding = yield* host.bind(name, ir);
        return yield* binding.get({ user: "someone" });
    });
    return { a: yield* view("one"), b: yield* view("two") };
});
const serve = Effect.fnUntraced(function* (view: BoundOntology, tools = inspect()) {
    const { port1, port2 } = new MessageChannel();
    yield* serveWebAppPort(port1, view, tools.admit);
    return port2;
});
const launch = Effect.fnUntraced(function* (view: BoundOntology, tools = inspect()) {
    const port = yield* serve(view, tools);
    return yield* Effect.acquireRelease(
        Effect.promise(() => connectPort<Journal>(port)),
        (client) => Effect.promise(client.cleanup)
    );
});

test("two guest replicas share updates through one scoped parent while an equally shaped installation stays isolated", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { a, b } = yield* open();
            const tools = inspect();
            const one = yield* launch(a, tools);
            const sibling = yield* launch(a);
            const other = yield* launch(b);
            const get = () => other.query(notes, { readFrom: "replica" });
            expect(yield* Effect.promise(get)).toEqual([]);
            const live = one.liveQuery(notes);
            const cancel = live.subscribe(() => {});
            try {
                yield* Effect.promise(async () => {
                    await expect.poll(() => live.getSnapshot()).toMatchObject({ data: [] });
                    const item = { id: "private-id", text: "private-text" };
                    await sibling.actions.record(item);
                    await expect.poll(() => live.getSnapshot()).toMatchObject({ data: [item] });
                    expect(await get()).toEqual([]);
                    expect(await one.query(notes, { readFrom: "local" })).toEqual([item]);
                });
                const report = tools.getSnapshot();
                expect(report.operations.Describe).toBeGreaterThan(0);
                expect(report.operations.LiveQuery).toBeGreaterThan(0);
                expect(JSON.stringify(report)).not.toMatch(/private|someone|Note/);
            } finally {
                cancel();
            }
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout(10000))
    );
}, 15000);

test("a raw guest cannot select another app or administer the shell and can continue using its view", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { a } = yield* open();
            const tools = inspect();
            const port = yield* serve(a, tools);
            const client = yield* workerClient(() => port);
            expect(yield* Effect.isFailure(client.ontology("two"))).toBe(true);
            const endpoint = yield* client.ontology();
            expect(endpoint.backend.speculative).toBeDefined();
            expect(yield* Effect.isFailure(endpoint.operations.releaseOwner)).toBe(true);
            expect(yield* Effect.isFailure(endpoint.operations.deleteLocalData)).toBe(true);
            expect(yield* Effect.isFailure(endpoint.operations.outbox.remove("another-client"))).toBe(true);
            expect(yield* Effect.isFailure(client.ontology(undefined, { resource: "system" }))).toBe(true);
            expect(tools.getSnapshot().denied).toBeGreaterThan(0);
            const record = { id: "id", text: "welcome" };
            yield* endpoint.backend.applyAction({ id: "hello", name: "record", parameters: record });
            const child = yield* launch(a);
            expect(yield* Effect.promise(() => child.query(notes, { readFrom: "replica" }))).toEqual([
                record,
            ]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout(6000))
    );
}, 10000);
