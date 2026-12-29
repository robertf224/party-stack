import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { nodeContract, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect, Stream } from "effect";
import { expect, it } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";
import directory from "../temp/directory.graph?raw";
import source from "../temp/isolated.graph?raw";

it("a packaged function can query a packaged adapter with a separate worker for each principal", async () => {
    const seen: string[] = [];
    let cancelled = 0;
    let streaming = 0;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const graph = decodeGraph(source);
                const host = yield* makeHost({
                    providers: [
                        egressProvider("directory", {
                            origin: "https://directory.example",
                            version: "1",
                            fetch: (request, grant) =>
                                Effect.sync(() => {
                                    if (request.url === "https://directory.example/api/stream") {
                                        streaming++;
                                        return new Response(
                                            new ReadableStream<Uint8Array>({
                                                start(controller) {
                                                    controller.enqueue(new TextEncoder().encode("first"));
                                                },
                                                cancel() {
                                                    cancelled++;
                                                },
                                            })
                                        );
                                    }
                                    expect(request.url).toBe("https://directory.example/api/me");
                                    const name = String(grant.principal.user);
                                    seen.push(name);
                                    return new Response("profile-" + name);
                                }),
                        }),
                    ],
                });
                yield* host.deploy("team", graph);
                const binding = yield* host.bind("team", nodeContract(graph).ontology);
                for (const user of ["alice", "ben", "alice"]) {
                    const view = yield* binding.get({ user });
                    expect(yield* view.backend.executeFunction("lookup", {})).toBe(
                        user + " saw profile-" + user
                    );
                }
                expect(seen).toEqual(["alice", "ben", "alice"]);
                const view = yield* binding.get({ user: "alice" });
                for (const [id, expected] of [
                    ["one", "alice-0"],
                    ["two", "alice-1"],
                    ["one", "alice-0"],
                ] as const) {
                    const receipt = yield* view.backend.applyAction({
                        name: "remember",
                        id,
                        parameters: { id },
                    });
                    expect(receipt.result).toBe(expected);
                }
                expect(seen).toEqual(["alice", "ben", "alice"]);
                const tokens = view.backend.streamFunction!("answer", {});
                expect(streaming).toBe(0);
                expect(yield* tokens.pipe(Stream.take(1), Stream.runCollect)).toEqual([
                    { text: "first", user: "alice" },
                ]);
                expect([streaming, cancelled]).toEqual([1, 1]);
                expect(yield* Stream.runCollect(view.backend.streamFunction!("counts", {}))).toEqual([
                    1, 2, 3,
                ]);
            })
        ).pipe(
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 20000);

it("isolated adapters scope registration, invalidate without exposing raw events and serve streamed results", async () => {
    const requests: string[] = [];
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const graph = decodeGraph(directory);
                const host = yield* makeHost({
                    providers: [
                        egressProvider("api", {
                            version: "1",
                            origin: "https://external.example",
                            fetch: (request) =>
                                Effect.sync(() => {
                                    requests.push(new URL(request.url).pathname);
                                    return new Response("ok");
                                }),
                        }),
                    ],
                });
                yield* host.deploy("external", graph);
                const binding = yield* host.bind("external", nodeContract(graph).ontology);
                const view = yield* binding.get({ user: "alice" });
                expect(requests).toEqual([]);
                const watch = view.backend.watch?.(objectDocument(objectSubset("Profile")));
                expect(watch).toBeDefined();
                const stream = yield* watch!;
                expect(requests).toEqual(["/watch/start"]);
                expect(yield* stream.pipe(Stream.take(1), Stream.runCollect)).toEqual([undefined]);
                expect(requests).toEqual(["/watch/start", "/watch/event"]);
                expect(yield* Stream.runCollect(view.backend.streamFunction!("events", {}))).toEqual([
                    "alice",
                    "tail",
                ]);
            })
        ).pipe(
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 20000);
