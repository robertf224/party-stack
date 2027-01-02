import { queryData, readObjects } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    adapter,
    moduleReference,
    egress,
    implementOntology,
    provide,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { deriveEgress, instantiate, deleteObject, lookup } from "@party-stack/ontology-spec/program";
import { field, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { nodeContract, decodeGraph, build, moduleSignature } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect, Schema, Stream } from "effect";
import { expect, it } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";
import { workerWebSocket } from "../src/webSocket.js";
import account from "../temp/account.graph?raw";
import catalog from "../temp/catalog.graph?raw";
import customer from "../temp/customer.graph?raw";
import directory from "../temp/directory.graph?raw";
import handler from "../temp/handler.graph?raw";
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
                const upload = yield* view.backend.applyAction({ name: "upload", id: "doc", parameters: {} });
                expect(upload.result).toBe("text/plain 100004");
                expect(yield* view.backend.executeFunction("preview", {})).toBe("100004 part");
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
                        // A second type borrows the same guest and socket. It can
                        // progress before the first listener has issued a pull.
                        yield* Effect.scoped(
                            Effect.gen(function* () {
                                const other = yield* view.backend.watch!(
                                    objectDocument(objectSubset("Team"))
                                )!;
                                expect(yield* other.pipe(Stream.take(2), Stream.runCollect)).toEqual([
                                    undefined,
                                    undefined,
                                ]);
                                expect(opened).toHaveLength(1);
                            })
                        );
                        expect(yield* stream.pipe(Stream.take(41), Stream.runCollect)).toEqual(
                            Array(41).fill(undefined)
                        );
                    })
                );
                expect(requests).toEqual(["/watch/start", "/watch/event", "/watch/event"]);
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
                            allow: [egressAuthority("https://id.example", { methods: ["GET", "POST"] })],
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
                const accounts = queryData(
                    alice.backend,
                    objectDocument(objectSubset("OAuthConnection"), ["access"])
                );
                expect((yield* accounts).rows).toEqual([{ access: undefined }]);
                yield* admin.backend.applyAction({
                    id: "approve",
                    name: "setOAuthAccess",
                    parameters: { connection: key, allow: ["userProfile"] },
                });
                const [approved] = Schema.decodeUnknownSync(
                    Schema.NonEmptyArray(
                        Schema.Struct({ access: Schema.Struct({ userProfile: SourcedEgressReference }) })
                    )
                )((yield* accounts).rows);
                const api = yield* alice.egress!.open(approved.access.userProfile);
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

it("a separately installed connector discovers a definition through a scoped grant and loses access on replacement", async () => {
    const calls: string[] = [];
    await Effect.runPromise(
        Effect.gen(function* () {
            const graph = decodeGraph(catalog);
            const provider = decodeGraph(customer);
            const host = yield* makeHost({
                installation: {
                    authenticate: (key: string) => Effect.succeed(key === "ok" ? "owner" : "other"),
                    authorize: () => Effect.succeed(true),
                },
            });
            const owner = { credential: "ok" };
            const options = { ...owner, for: { deployment: "catalog" } };
            const plan = yield* host.plan("catalog", graph, owner);
            const slot = plan.nodes[0]!.imports.directory!;
            expect(plan.nodes).toHaveLength(1);
            expect(slot.module?.imports.map((f) => f.name).sort()).toEqual(["api", "version"]);
            expect(slot.module?.exports?.[0]?.type.kind).toBe("ontologyReference");
            expect(slot.module?.exports?.[0]?.contract).toBeUndefined();
            yield* host.deploy(plan, owner);
            const app = yield* (yield* host.bind("catalog", nodeContract(graph).ontology)).get({
                user: "alice",
            });
            yield* app.backend.applyAction({
                id: "key",
                name: "enroll",
                parameters: { id: "account" },
            });
            const attach = (
                version: string,
                deployment: { name: string; release: string; generation: number }
            ) =>
                app.backend.applyAction({
                    id: version,
                    name: "attach",
                    parameters: { account: "account", version, deployment },
                });
            const pin = ({
                name,
                release,
                generation,
            }: {
                name: string;
                release: string;
                generation: number;
            }) => ({ name, release, generation });
            const digest = yield* host.publish(provider);
            const proposal = yield* host.plan("extension", digest, options);
            expect(proposal.for).toEqual({
                ...options.for,
                release: plan.release,
                generation: plan.generation,
                bindings: { directory: { slot: slot.node, node: provider.root } },
            });
            expect(
                yield* Effect.isFailure(host.deploy("extension", digest, { ...options, credential: "other" }))
            ).toBe(true);
            // Even possession of an accurate prediction of an installation confers nothing.
            expect(yield* Effect.isFailure(attach("v2", pin(proposal)))).toBe(true);
            const selected = pin(yield* host.deploy(proposal, owner));
            expect(
                yield* Effect.isFailure(attach("v2", { ...selected, generation: selected.generation + 1 }))
            ).toBe(true);
            expect(yield* Effect.isFailure(attach("v2", { ...selected, release: "wrong" }))).toBe(true);
            yield* attach("v2", selected);
            const read = Effect.gen(function* () {
                const result = yield* queryData(app.backend, {
                    select: [
                        sub("all", {
                            from: { source: { objectType: "Source" }, binding: "s" },
                            select: [selectField("data", field("s", "data"))],
                        }),
                    ],
                });
                return (result.all as { data: OntologyReference }[]).map((row) => row.data);
            });
            const ref = (yield* read)[0]!;
            expect(calls).toEqual([]);
            const first = yield* app.open(ref);
            const second = yield* app.open(ref);
            expect(first.ir.objectTypes.map((o) => o.name)).toEqual(["Person"]);
            expect((yield* readObjects(second.backend, objectSubset("Person"))).rows[0]?.key).toBe(
                "guest-1:ok"
            );
            expect(calls).toEqual(["/data/v2/type", "/data/v2/items"]);
            const impl = provider.nodes[provider.root]!.implementation;
            if (impl.kind !== "adapter" || !("artifact" in impl))
                throw new Error("expected an adapter artifact");
            const code = provider.artifacts![impl.artifact]!;
            if (typeof code !== "string") throw new Error("expected a JavaScript artifact");
            const replacement = build(
                adapter("directory", {
                    imports: { api: s.egressReference(), version: s.string() },
                    run: { javascript: code.replace("guest-1:", "guest-2:"), export: impl.export },
                })
            );
            const next = pin(yield* host.deploy("extension", replacement, options));
            expect(next.generation).toBe(selected.generation + 1);
            expect(yield* Effect.isFailure(readObjects(first.backend, objectSubset("Person")))).toBe(true);
            expect(yield* Effect.isFailure(app.open(ref))).toBe(true);
            expect(yield* Effect.isFailure(attach("v3", selected))).toBe(true);
            expect(calls).toHaveLength(2);
            yield* attach("v3", next);
            const latest = yield* app.open((yield* read).find((r) => r.id !== ref.id)!);
            expect((yield* readObjects(latest.backend, objectSubset("Person"))).rows[0]?.key).toBe(
                "guest-2:ok"
            );
            expect(calls.slice(-2)).toEqual(["/data/v3/type", "/data/v3/items"]);
            yield* app.backend.applyAction({
                id: "remove",
                name: "revoke",
                parameters: { account: "account" },
            });
            expect(yield* Effect.isFailure(readObjects(latest.backend, objectSubset("Person")))).toBe(true);
            expect(calls).toHaveLength(4);
        }).pipe(
            Effect.scoped,
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    egress: {
                        version: "1",
                        allow: [egressAuthority("https://remote.example")],
                        fetch: (req) =>
                            Effect.sync(() => {
                                const path = new URL(req.url).pathname;
                                calls.push(path);
                                return new Response(path.endsWith("/type") ? "Person" : "ok");
                            }),
                    },
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 30000);

it("an installed owned function borrows an account like an adapter and loses it on revocation", async () => {
    const calls: string[] = [];
    const customer = decodeGraph(handler);
    const profile = moduleSignature({
        exports: { ontology: nodeContract(customer).ontology },
        imports: { api: s.egressReference() },
    });
    const account = { id: s.string(), api: s.egressReference("network") };
    const app = s.ontology({
        id: "settings",
        user: s.string(),
        objectTypes: {
            Account: s.objectType({ primaryKey: "id", properties: account }),
            User: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), profile: s.ontologyReference(profile.target) },
            }),
        },
        actionTypes: ({ createObject, objectReference }) => ({
            login: s.actionType({
                parameters: { id: account.id },
                program: ({ id }) => [createObject("Account", { id, api: deriveEgress("network") })],
            }),
            attach: s.actionType({
                parameters: { account: objectReference("Account"), deployment: moduleReference(profile) },
                program: ({ account, deployment }) => [
                    createObject("User", {
                        id: "one",
                        profile: instantiate(deployment, { api: lookup(account).api }).ontology,
                    }),
                ],
            }),
            revoke: s.actionType({
                parameters: { account: objectReference("Account") },
                program: ({ account }) => [deleteObject(account)],
            }),
        }),
    });
    const graph = build(
        provide(implementOntology(app), { profile, network: egressAuthority("https://remote.example/users") })
    );
    await Effect.runPromise(
        Effect.gen(function* () {
            const host = yield* makeHost({
                installation: {
                    authenticate: (key: string) => Effect.succeed(key === "ok" ? "owner" : undefined),
                    authorize: () => Effect.succeed(true),
                },
            });
            const installer = { credential: "ok" };
            yield* host.deploy("settings", graph, installer);
            const { name, release, generation } = yield* host.deploy("vendor", customer, {
                ...installer,
                for: { deployment: "settings" },
            });
            const parent = yield* (yield* host.bind("settings", app)).get({ user: "alice" });
            yield* parent.backend.applyAction({
                id: "login",
                name: "login",
                parameters: { id: "account" },
            });
            yield* parent.backend.applyAction({
                id: "attach",
                name: "attach",
                parameters: { account: "account", deployment: { name, release, generation } },
            });
            const { users } = yield* queryData(parent.backend, {
                select: [
                    sub("users", {
                        from: { source: { objectType: "User" }, binding: "u" },
                        select: [selectField("profile", field("u", "profile"))],
                    }),
                ],
            });
            const view = yield* parent.open((users as { profile: OntologyReference }[])[0]!.profile);
            const read = (path: string) => view.backend.executeFunction("read", { path });
            expect(yield* Effect.isFailure(read("/other"))).toBe(true);
            expect(yield* read("/users/me")).toBe("alice");
            yield* parent.backend.applyAction({
                id: "remove",
                name: "revoke",
                parameters: { account: "account" },
            });
            expect(yield* Effect.isFailure(read("/users/me"))).toBe(true);
            expect(calls).toEqual(["https://remote.example/users/me"]);
        }).pipe(
            Effect.scoped,
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    egress: {
                        version: "1",
                        allow: [egressAuthority("https://remote.example")],
                        fetch: (req) =>
                            Effect.sync(() => {
                                calls.push(req.url);
                                return new Response("alice");
                            }),
                    },
                    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
                })
            )
        )
    );
}, 30000);
