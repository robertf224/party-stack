import { createOntologyReplica, createOntologyServerClient, definePin } from "@party-stack/ontology";
import { createAuthenticationClient } from "@party-stack/ontology/authentication";
import { queryBuilder } from "@party-stack/ontology/query";
import * as q from "@party-stack/ontology/query/ir";
import { workerClient } from "@party-stack/ontology/worker";
import { Effect } from "effect";
import * as WebRuntime from "../src/WebRuntime.js";
import type { OntologyDefinition } from "@party-stack/ontology";
import type { OntologyReplica } from "@party-stack/ontology";

// Only the SharedWorker may open persistent storage.
indexedDB.open = () => {
    throw new Error("A page attempted to open persistent tables.");
};
const namespace = new URL(location.href).searchParams.get("scope")!;
const client = await createOntologyServerClient(
    workerClient(
        () =>
            new SharedWorker(new URL("./multi-ontology-owner.worker.ts", import.meta.url), {
                name: namespace,
                type: "module",
            })
    )
);
const connections = await createAuthenticationClient({
    client,
    platform: WebRuntime.webPlatform({ storage: "memory" }),
}).catch((error: unknown) => {
    Reflect.set(window, "serverFailure", error);
    return undefined;
});
const selected = async () => {
    const row = (await connections!.connections()).find((row) => row.userId === "alice");
    if (!row) throw new Error("Alice is not connected.");
    return row;
};
const open = async (ontologyId: string) =>
    createOntologyReplica({
        client,
        ontology: `counters/${encodeURIComponent((await selected()).id)}/${ontologyId}`,
        platform: WebRuntime.webPlatform({ storage: "memory" }),
        traceRecording: "buffer",
        writes: { defaultVisibility: "optimistic" },
    });
const command = (name: string, parameters: Record<string, unknown>) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.flatMap(client.ontology("connect"), (value) =>
                value.backend.applyAction({ id: crypto.randomUUID(), name, parameters })
            )
        )
    );
const traceSubscriptions: (() => void)[] = [];
const tracingViews = new Map<string, OntologyReplica>();
const counters = definePin("counters", {
    query: {
        select: [
            q.sub("counters", {
                from: { source: { objectType: "Counter" }, binding: "c" },
                select: [
                    q.selectField("id", q.field("c", "id")),
                    q.selectField("count", q.field("c", "count")),
                ],
            }),
        ],
    },
});

if (connections)
    Reflect.set(window, "serverTest", {
        signIn: (userId: string) => connections.attachExternalSession("fixture", userId),
        connections: async () =>
            (await connections.connections()).map((row) => ({
                userId: row.userId,
                state: { status: row.status },
            })),
        setPin: async (ontologyId: string) => {
            const live = await open(ontologyId);
            try {
                await live.pins(counters).set();
            } finally {
                await live.cleanup();
            }
        },
        // `device`: downloads in the shared worker's replica, which every tab's `pins` targets.
        // `tab`: downloads in this tab's own memory replica, which should stay empty.
        pin: async (ontologyId: string) => {
            const live = await open(ontologyId);
            try {
                const device = await new Promise<import("@party-stack/ontology").PinRecord[]>(
                    (resolve, reject) => live.pins.entries.subscribe({ onData: resolve, onError: reject })
                );
                return {
                    device: device.map((pin) => ({
                        name: pin.name,
                        ready: pin.ready,
                        attachments: pin.attachments,
                    })),
                    tab: (await Effect.runPromise(live.replica.demand.pins.list)).map((pin) => pin.name),
                };
            } finally {
                await live.cleanup();
            }
        },
        clearPin: async (ontologyId: string) => {
            const live = await open(ontologyId);
            try {
                await live.pins.clear("counters");
            } finally {
                await live.cleanup();
            }
        },
        rows: async (ontologyId: string) => {
            const live = await open(ontologyId);
            try {
                return await live.query(queryBuilder<OntologyDefinition>().from({ counter: "Counter" }), {
                    readFrom: "replica",
                });
            } finally {
                await live.cleanup();
            }
        },
        increment: async (ontologyId: string) => {
            const live = await open(ontologyId);
            try {
                await live.actions.increment!({});
            } finally {
                await live.cleanup();
            }
        },
        startTracing: async (ontologyId: string) => {
            const live = await open(ontologyId);
            tracingViews.set(ontologyId, live);
            if (!live.traces || !live.diagnostics?.parent?.traces)
                throw new Error("Missing default worker diagnostics.");
            const traces = live.diagnostics.parent.traces;
            await new Promise<void>((resolve) => {
                traceSubscriptions.push(traces.subscribe(() => resolve()));
            });
        },
        traces: async (ontologyId: string) => {
            const live = tracingViews.get(ontologyId)!;
            return live.diagnostics?.parent?.traces?.getSnapshot();
        },
        clearTraces: async (ontologyId: string) => {
            const live = tracingViews.get(ontologyId)!;
            live.diagnostics?.parent?.traces?.clear();
            return live.diagnostics?.parent?.traces?.getSnapshot();
        },
        rejectedUnknownAction: async () => {
            try {
                await command("constructor", {});
                return "allowed";
            } catch (error) {
                return (error as { kind: string }).kind;
            }
        },
        upload: async () => {
            const live = await open("first-ontology");
            try {
                const result = await live.attachments.create(
                    new Blob([new Uint8Array(3 * 64 * 1024 + 7).fill(7)], {
                        type: "application/octet-stream",
                    }),
                    { eager: true }
                );
                await result.isMaterialized;
                return result.attachment;
            } finally {
                await live.cleanup();
            }
        },
        download: async (attachment: Parameters<OntologyReplica["attachments"]["blob"]>[0]) => {
            const live = await open("first-ontology");
            try {
                const blob = await live.attachments.blob(attachment);
                const bytes = new Uint8Array(await blob.arrayBuffer());
                return { size: bytes.length, first: bytes[0], last: bytes.at(-1) };
            } finally {
                await live.cleanup();
            }
        },
        disconnect: async () => connections.signOut(await selected()),
        forget: async () => command("forgetAccount", { connectionId: (await selected()).id }),
        cleanup: async () => {
            for (const unsubscribe of traceSubscriptions) unsubscribe();
            await Promise.allSettled([...tracingViews.values()].map((view) => view.cleanup()));
            await connections.cleanup();
            await client.cleanup();
        },
    });
