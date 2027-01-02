import { resolve } from "node:path";
import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Scope, Exit } from "effect";
import { TestClock } from "effect/testing";
import { bundleDeployment } from "./bundle.js";
import { chat, output } from "./examples/assistant.js";
import { loadTrustedJavaScript } from "./module-node.js";

const eventually = <A, E>(read: Effect.Effect<A, E>, done: (v: A) => boolean) =>
    Effect.gen(function* () {
        for (let n = 0; n < 100; n++) {
            const value = yield* read;
            if (done(value)) return value;
            yield* TestClock.adjust(10);
        }
        return yield* read;
    });

it.effect(
    "a packaged agent delivers authorized text before completion and makes progress on another turn",
    ({ expect }) =>
        Effect.gen(function* () {
            const graph = yield* bundleDeployment(
                resolve(import.meta.dirname, "examples/assistant.ts"),
                "update"
            );
            if (!("releases" in graph)) throw new TypeError("Expected a graph.");
            const release = Object.values(graph.releases)[0]!;
            expect(release.manifest.implementation.functions.lookup?.imports).toBeUndefined();
            expect(release.manifest.implementation.functions.respond?.imports).toEqual({
                model: expect.objectContaining({ kind: "egressReference" }),
            });
            const calls: unknown[] = [];
            let held: ReadableStreamDefaultController<Uint8Array> | undefined;
            let last: AbortSignal | undefined;
            const encoder = new TextEncoder();
            const network = {
                version: "one",
                allow: [{ origin: "https://model.example", methods: ["POST"], pathPrefix: "/reply" }],
                fetch: (request: Request) =>
                    Effect.gen(function* () {
                        const payload = yield* Effect.promise(
                            () => request.json() as Promise<{ question: string }>
                        );
                        calls.push([{ user: yield* CurrentUser }, payload]);
                        if (payload.question === "continue") return new Response("quick");
                        return new Response(
                            new ReadableStream<Uint8Array>({
                                start(controller) {
                                    held = controller;
                                    last = request.signal;
                                    request.signal.addEventListener(
                                        "abort",
                                        () => controller.error(new Error("scope closed")),
                                        { once: true }
                                    );
                                    const start = encoder.encode("first ☀");
                                    controller.enqueue(start.slice(0, -1));
                                    controller.enqueue(start.slice(-1));
                                },
                            })
                        );
                    }),
            };
            const session = yield* Scope.make();
            const host = yield* makeHost({ loadJavaScript: loadTrustedJavaScript }).pipe(
                Effect.updateService(Platform, (p) => ({ ...p, egress: network })),
                Scope.provide(session)
            );
            yield* host.deploy("demo", graph);
            const binding = yield* host.bind("demo", chat);
            const alice = yield* binding.get({ user: "alice" });
            const bob = yield* binding.get({ user: "bob" });
            const a = yield* alice.openExport(output);
            const b = yield* bob.openExport(output);
            const batch = readObjects(a.backend, objectSubset("TextBatch"));
            const turns = readObjects(a.backend, objectSubset("Turn"));
            const status = Effect.map(turns, (r) => r.rows[0]?.value.status);
            const text = Effect.map(batch, (r) =>
                r.rows
                    .map((row) => row.value)
                    .sort((a, b) => Number(a.offset) - Number(b.offset))
                    .flatMap((row) => row.items)
                    .join("")
            );
            yield* alice.backend.applyAction({
                id: "article",
                name: "save",
                parameters: { id: "intro", text: "private note" },
            });
            const first = { id: "same", name: "ask", parameters: { question: "explain", topic: "intro" } };
            const receipt = yield* alice.backend.applyAction(first);
            expect(yield* eventually(text, (t) => t.length > 0)).toBe("first ☀");
            expect((yield* batch).rows).toHaveLength(1);
            expect(yield* status).toBe("running");
            expect((yield* readObjects(b.backend, objectSubset("TextBatch"))).rows).toHaveLength(0);
            expect(
                yield* Effect.isFailure(
                    a.backend.applyAction({ name: "append", id: "forged", parameters: {} })
                )
            ).toBe(true);
            yield* bob.backend.applyAction({
                ...first,
                parameters: { question: "continue", topic: "intro" },
            });
            const second = Effect.map(
                readObjects(b.backend, objectSubset("Turn")),
                (r) => r.rows[0]?.value.status
            );
            expect(yield* eventually(second, (s) => s === "completed")).toBe("completed");
            expect(yield* status).toBe("running");
            expect(calls).toEqual([
                [{ user: "alice" }, { question: "explain", context: "private note" }],
                [{ user: "bob" }, { question: "continue", context: "" }],
            ]);
            // A healthy but idle source can exceed the normal recovery lease.
            yield* TestClock.adjust(65_000);
            expect(yield* status).toBe("running");
            const reply = held!;
            for (let i = 0; i < 8; i++) reply.enqueue(encoder.encode(String(i)));
            reply.close();
            expect(yield* eventually(status, (s) => s === "completed")).toBe("completed");
            expect(yield* text).toBe("first ☀01234567");
            expect(yield* alice.backend.applyAction(first)).toEqual(receipt);
            expect(calls).toHaveLength(2);
            const lost = { ...first, id: "interrupted" };
            const lostReceipt = yield* alice.backend.applyAction(lost);
            const lostId = (lostReceipt.result as { runId: string }).runId;
            const published = Effect.map(batch, (r) => r.rows.some((row) => row.value.id === lostId));
            expect(yield* eventually(published, Boolean)).toBe(true);
            expect(held).not.toBe(reply);
            held!.error(new Error("closed"));
            const uncertain = Effect.map(turns, (r) =>
                r.rows.some((row) => row.value.status === "uncertain")
            );
            const seen = yield* eventually(uncertain, Boolean);
            expect(seen).toBe(true);
            yield* TestClock.adjust(65_000);
            yield* alice.backend.applyAction(lost);
            expect(calls).toHaveLength(3);
            expect(JSON.stringify((yield* turns).rows)).not.toContain("private note");
            const third = yield* alice.backend.applyAction({ ...first, id: "evict" });
            const thirdId = (third.result as { runId: string }).runId;
            expect(
                yield* eventually(
                    Effect.map(batch, (r) => r.rows.some((row) => row.value.id === thirdId)),
                    Boolean
                )
            ).toBe(true);
            expect(last?.aborted).toBe(false);
            yield* Scope.close(session, Exit.void);
            expect(last?.aborted).toBe(true);
            expect(calls).toHaveLength(4);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))),
    15000
);
