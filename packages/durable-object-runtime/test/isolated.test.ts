import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { egress } from "@party-stack/ontology-spec";
import { nodeContract, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect, Stream } from "effect";
import { expect, it } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";
import { workerWebSocket } from "../src/webSocket.js";
import account from "../temp/account.graph?raw";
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
                const host = yield* makeHost({}).pipe(
                    Effect.updateService(Platform, (p) => ({
                        ...p,
                        egress: {
                            allow: ["https://directory.example"],
                            version: "1",
                            fetch: (request: Request) =>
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
                                    const url = new URL(request.url);
                                    expect(url.origin + url.pathname).toBe(
                                        "https://directory.example/api/me"
                                    );
                                    const name = url.searchParams.get("user")!;
                                    seen.push(name);
                                    return new Response("profile-" + name);
                                }),
                        },
                    }))
                );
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
                expect(yield* view.backend.executeFunction("plus", { left: 19, right: 23 })).toBe(42);
                for (const [id, expected] of [
                    ["one", "alice-1"],
                    ["two", "alice-2"],
                    ["one", "alice-1"],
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
    const opened: string[] = [];
    let closed = 0;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const graph = decodeGraph(directory);
                const host = yield* makeHost({}).pipe(
                    Effect.updateService(Platform, (p) => ({
                        ...p,
                        egress: {
                            version: "1",
                            allow: [egress("https://external.example/watch", { webSocket: true })],
                            createWebSocket: workerWebSocket(async (request) => {
                                opened.push(request.url);
                                const { 0: client, 1: server } = new WebSocketPair();

                                server.binaryType = "arraybuffer";
                                server.accept();
                                server.addEventListener("message", (event) => server.send(event.data));
                                server.addEventListener("close", () => {
                                    closed++;
                                    server.close();
                                });
                                return new Response(null, { status: 101, webSocket: client });
                            }),
                            fetch: (request: Request) =>
                                Effect.sync(() => {
                                    requests.push(new URL(request.url).pathname);
                                    return new Response("ok");
                                }),
                        },
                    }))
                );
                yield* host.deploy("external", graph);
                const binding = yield* host.bind("external", nodeContract(graph).ontology);
                const view = yield* binding.get({ user: "alice" });
                expect(requests).toEqual([]);
                const watch = view.backend.watch?.(objectDocument(objectSubset("Profile")));
                expect(watch).toBeDefined();
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const stream = yield* watch!;
                        expect(requests).toEqual(["/watch/start"]);
                        expect(opened).toEqual(["https://external.example/watch/stream"]);
                        expect(yield* stream.pipe(Stream.take(41), Stream.runCollect)).toEqual(
                            Array(41).fill(undefined)
                        );
                    })
                );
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
    expect(closed).toBe(1);
}, 20000);

it("Connect logs in and signs requests in an isolated worker with only the installed grants", async () => {
    const calls: string[] = [];
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const graph = decodeGraph(account);
                const host = yield* makeHost({
                    installation: {
                        authenticate: (credential: string) =>
                            Effect.succeed(credential === "test-only" ? "issuer" : undefined),
                        authorize: () => Effect.succeed(true),
                    },
                }).pipe(
                    Effect.updateService(Platform, (p) => ({
                        ...p,
                        egress: {
                            version: "1",
                            allow: ["https://id.example"],
                            fetch: (req: Request) =>
                                Effect.gen(function* () {
                                    const { pathname } = new URL(req.url);
                                    calls.push(pathname);
                                    if (pathname === "/token") {
                                        expect(yield* CurrentUser).toBe("issuer");
                                        const body = new URLSearchParams(
                                            new TextDecoder().decode(
                                                yield* Effect.promise(() => req.arrayBuffer())
                                            )
                                        );
                                        expect(body.get("code_verifier")).toBeTruthy();
                                        expect(body.get("code")).toBe("once");
                                        return Response.json({
                                            token_type: "Bearer",
                                            access_token: "hidden",
                                        });
                                    }
                                    expect(req.headers.get("authorization")).toBe("Bearer hidden");
                                    if (pathname === "/me") return Response.json({ sub: "external" });
                                    return new Response("signed");
                                }),
                        },
                    }))
                );
                yield* host.deploy("app", graph, { credential: "test-only" });
                const binding = yield* host.bind("app", nodeContract(graph).ontology);
                const alice = yield* binding.get({ user: "alice" });
                const admin = yield* binding.get({ user: "operator" });
                const redirectUrl = "https://portal.example/callback";
                const begin = yield* alice.backend.applyAction({
                    id: "one",
                    name: "beginAuthorization",
                    parameters: { applicationId: "portal", redirectUrl },
                });
                const state = (begin.result as { id: string }).id;
                const finish = yield* alice.backend.applyAction({
                    id: "two",
                    name: "completeAuthorization",
                    parameters: { callbackUrl: redirectUrl + "?code=once&state=" + state },
                });
                const key = (finish.result as { connectionId: string }).connectionId;
                const ref = {
                    egress: "userProfile",
                    source: { objectType: "OAuthConnection", property: "access", primaryKey: key },
                };
                expect(yield* Effect.isFailure(alice.egress!.open(ref))).toBe(true);
                yield* admin.backend.applyAction({
                    id: "approve",
                    name: "setOAuthAccess",
                    parameters: { connection: key, allow: ["userProfile"] },
                });
                const api = yield* alice.egress!.open(ref);
                expect(yield* Effect.isFailure(api.fetch("/token"))).toBe(true);
                const response = yield* api.fetch("/profile");
                expect(yield* Effect.promise(() => response.text())).toBe("signed");
                yield* alice.backend.applyAction({
                    id: "remove",
                    name: "forgetConnection",
                    parameters: { connectionId: key },
                });
                expect(yield* Effect.isFailure(api.fetch("/profile"))).toBe(true);
                expect(calls).toEqual(["/token", "/me", "/profile"]);
            })
        ).pipe(
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 30000);
