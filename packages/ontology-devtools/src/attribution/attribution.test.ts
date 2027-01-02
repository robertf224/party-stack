import { createOntologyReplica, type OntologyIR } from "@party-stack/ontology";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { queryBuilder } from "@party-stack/ontology/query";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { queryOwners } from "./native.js";
import { registerQueryConsumer, queryConsumers, subscribeAttribution } from "./registry.js";

const ir: OntologyIR = {
    types: [],
    actionTypes: [],
    linkTypes: [],
    functions: [],
    objectTypes: ["Note", "Task"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name + "s",
        primaryKey: "id",
        properties: [{ name: "id", displayName: "ID", type: { kind: "string", value: {} } }],
    })),
};
type Definition = {
    objectTypes: {
        Note: { primaryKey: "id"; properties: { id: string } };
        Task: { primaryKey: "id"; properties: { id: string } };
    };
    actionTypes: {};
    functions: {};
};
const owner = (id: string) => ({ id, name: id, source: id + ".tsx" });
const builder = queryBuilder<Definition>();
const preview = builder.fragment("Note", (row) => ({ meta: { label: row.id } }));
const notes = builder.from({ note: "Note" }).select(({ note }) => ({ id: note.id, card: preview(note) }));

test("one shared result attributes nested fields only to committed instances with that exact object and view", async () => {
    const live = await createOntologyReplica<Definition>({
        ir,
        backend: makeOwnedBackend({ ir }).pipe(
            Effect.tap((backend) => backend.storage.transaction((tx) => tx.put("Note", { id: "one" })))
        ),
    });
    const updates = vi.fn();
    const stop = subscribeAttribution(updates);
    const release: (() => void)[] = [];
    try {
        const handle = live.liveQuery(notes);
        release.push(handle.subscribe(() => {}));
        await expect.poll(() => handle.getSnapshot().status).toBe("ready");
        const result = handle.getSnapshot();
        if (result.status !== "ready") throw new Error("Not ready");
        const { card } = result.data[0]!;
        const unmount = registerQueryConsumer(owner("preview"), card.meta, "fragment");
        release.push(
            unmount,
            registerQueryConsumer(owner("copy"), { ...card.meta }, "fragment"),
            registerQueryConsumer(owner("parent"), result),
            registerQueryConsumer(owner("parent"), result),
            registerQueryConsumer(owner("second"), result)
        );
        const inspect = () => [...queryOwners(live.diagnostics, ir).values()];
        expect(queryOwners({ queryPlan: () => undefined }, ir).size).toBe(0);
        expect(inspect()).toHaveLength(1);
        expect(
            inspect()[0]!
                .owners.map((o) => o.id)
                .sort()
        ).toEqual(["parent", "preview", "second"]);
        expect([...inspect()[0]!.fragments.values()]).toEqual([{ owner: owner("preview"), fields: ["id"] }]);
        expect(updates).toHaveBeenCalledTimes(5);
        unmount();
        expect(inspect()[0]!.owners.map((o) => o.id)).toEqual(["parent", "second"]);
        expect(inspect()[0]!.fragments.size).toBe(0);
    } finally {
        for (const dispose of release) dispose();
        stop();
        await live.cleanup();
    }
    expect(queryConsumers()).toEqual([]);
});

test("named roots attribute children only to their own type, without inspecting opaque values", async () => {
    const live = await createOntologyReplica<Definition>({
        ir,
        backend: makeOwnedBackend({ ir }).pipe(
            Effect.tap((backend) =>
                backend.storage.transaction((tx) =>
                    Effect.all([tx.put("Note", { id: "same" }), tx.put("Task", { id: "same" })])
                )
            )
        ),
    });
    const released: (() => void)[] = [];
    try {
        const handle = live.liveQuery({
            notes,
            tasks: builder.from({ task: "Task" }).select(({ task }) => ({ id: task.id })),
        });
        released.push(handle.subscribe(() => {}));
        await expect.poll(() => handle.getSnapshot().status).toBe("ready");
        const result = handle.getSnapshot();
        if (result.status !== "ready") throw new Error("Not ready");
        const unknown = new Proxy(
            {},
            {
                get() {
                    throw new Error("inspected unknown property");
                },
            }
        );
        released.push(
            registerQueryConsumer(owner("parent"), result),
            registerQueryConsumer(owner("card"), result.data.notes[0]!.card, "fragment"),
            registerQueryConsumer(owner("opaque"), unknown, "fragment")
        );
        const tracked = queryOwners(live.diagnostics, ir);
        const byRoot = [...tracked.values()].map((group) => group.owners.map((o) => o.id));
        expect(byRoot).toHaveLength(2);
        expect(byRoot).toContainEqual(["parent", "card"]);
        expect(byRoot).toContainEqual(["parent"]);
    } finally {
        for (const stop of released) stop();
        await live.cleanup();
    }
});
