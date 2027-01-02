import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { adapterProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { CurrentInvocation } from "@party-stack/ontology-host/projection";
import { getObject, egressAuthority } from "@party-stack/ontology-spec";
import {
    schema as s,
    adapter,
    implementOntology as makeImplementation,
    provide,
    egress,
} from "@party-stack/ontology-spec";
import { eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, type PlatformEgress } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { durableObjectProvider } from "../src/hosting.js";
import { api, imports, inventory, release, vault, audit } from "./egressFixture.js";
import type { HostedEgress } from "./hosted.js";

const namespace = (env as unknown as { HOSTED_EGRESS: DurableObjectNamespace<HostedEgress> }).HOSTED_EGRESS;
const saved = egressAuthority("https://profiles.example", { pathPrefix: "/api", webSocket: true });
const directory = egress("https://profiles.example", { pathPrefix: "/api", methods: ["POST"] });
const account = getObject(
    provide(adapter({ ...inventory, id: "team" }, "inventory"), { saved }),
    "Account",
    "external"
);
const module = provide(
    provide(
        adapter(makeImplementation(api, { imports }), {
            imports: {
                audit: s.egressReference(),
                directory: s.egressReference(),
                team: s.egressReference(),
                owner: s.string(),
            },
            run: "reader",
        }),
        { audit, directory, team: account.egress, owner: account.owner }
    ),
    {
        saved,
        vault: provide(adapter(vault, "inventory"), { saved }),
        inventory: provide(adapter(inventory, "inventory"), { saved }),
    }
);
const graph = build(module);

it("a hosted function uses private and projected grants without trusting the object's URL, account or extra read permissions", async () => {
    const requests: string[] = [];
    const signals: AbortSignal[] = [];
    const sockets: string[] = [];
    let revoked = false;
    let teamOwner = "service";
    const service: PlatformEgress = {
        createWebSocket: (url) =>
            Effect.sync(() => {
                sockets.push(url);
                const pair = new WebSocketPair();
                const client = pair[0];
                const server = pair[1];
                client.accept();
                server.binaryType = "arraybuffer";
                server.accept();
                server.addEventListener("message", (event) => {
                    if (url.endsWith("/revoked")) revoked = true;
                    server.send(event.data);
                    if (typeof event.data !== "string") server.send("private buffered data");
                });
                server.addEventListener("close", () => server.close());
                return client;
            }),
        version: "1",
        allow: [audit, directory, saved],
        fetch: Effect.fnUntraced(function* (request) {
            expect(request.redirect).toBe("manual");
            // Some Workers compatibility dates omit the credentials field.
            expect([undefined, "omit"]).toContain(request.credentials);
            expect(request.headers.has("authorization")).toBe(false);
            if (request.url.endsWith("/redirect")) return Response.redirect("https://other.example");
            signals.push(request.signal);
            const body = yield* Effect.promise(() => request.text());
            const value = [request.method, request.url, body].join(" ");
            requests.push(value);
            return new Response(value);
        }),
    };
    await Effect.runPromise(
        Effect.gen(function* () {
            const host = yield* makeHost({
                installation: {
                    authenticate: (credential: string) =>
                        Effect.succeed(credential === "test" ? "service" : "alice"),
                    authorize: () => Effect.succeed(true),
                },
                providers: [
                    adapterProvider("reader", durableObjectProvider(namespace, release)),
                    adapterProvider("inventory", {
                        version: "1",
                        open: ({ partition, definition: ir }) =>
                            Effect.succeed(
                                makeOntologyBackend({
                                    ir,
                                    sourceId: partition.namespace,
                                    name: "inventory",
                                    networks: [],
                                    execute: objectExecutor(() =>
                                        Effect.map(CurrentInvocation, (invocation) => {
                                            const id = ir.id === "vault" ? "nested" : "external";
                                            const grant = invocation!.egressIssuers!.saved + ":" + id;
                                            const value = {
                                                id,
                                                owner: ir.id === "team" ? teamOwner : "alice",
                                                egress: { egress: "saved", grant },
                                            };
                                            return {
                                                rows:
                                                    revoked && id === "external" ? [] : [{ key: id, value }],
                                                complete: true,
                                            };
                                        })
                                    ),
                                    action: () => undefined,
                                    executeFunction: () => Effect.die("no functions"),
                                })
                            ),
                    }),
                ],
            });
            const name = crypto.randomUUID();
            const install = { credential: "test" };
            expect(yield* Effect.isFailure(host.plan(name, graph, { credential: "other" }))).toBe(true);
            const plan = yield* host.plan(name, graph, install);
            expect(plan.nodes.find((n) => n.id === graph.root)?.actionTypes?.notify).toMatchObject({
                imports: { team: { kind: "egressReference" }, owner: { kind: "string" } },
                runAs: "service",
            });
            yield* host.deploy(plan, install);
            const binding = yield* host.bind(name, api);
            const alice = yield* binding.get({ user: "alice" });
            const guest = yield* binding.get({ user: "guest" });
            yield* alice.backend.applyAction({
                name: "add",
                id: "new",
                parameters: { id: "local", owner: "alice" },
            });
            const notify = (id: string) => alice.backend.applyAction({ name: "notify", id, parameters: {} });
            expect((yield* notify("service")).result).toBe("GET https://profiles.example/api/team ");
            teamOwner = "alice";
            expect(yield* Effect.isFailure(notify("personal"))).toBe(true);
            expect(requests.splice(0)).toEqual(["GET https://profiles.example/api/team "]);
            const record = { name: "record", id: "record", parameters: {} };
            const receipt = yield* alice.backend.applyAction(record);
            expect(receipt.result).toBe("POST https://profiles.example/audit recorded");
            expect(
                alice.backend.actionCapabilities?.find((entry) => entry.name === record.name)
                    ?.supportsIdempotency ?? alice.backend.supportsIdempotency
            ).toBe(false);
            expect(requests.splice(0)).toEqual([receipt.result]);
            const request = (mode: string, path = "/api/profile", user = alice) =>
                user.backend.executeFunction("request", { mode, path });
            expect(yield* request("fixed")).toBe("POST https://profiles.example/api/profile hello");
            expect(yield* request("import")).toBe("GET https://profiles.example/api/profile ");
            expect(yield* request("child")).toBe("GET https://profiles.example/api/profile ");
            expect(yield* request("local")).toBe("GET https://profiles.example/api/profile ");
            expect(yield* request("import", "/api/profile", guest)).toBe("missing");
            expect(yield* Effect.isFailure(request("local", "/api/profile", guest))).toBe(true);
            expect(yield* Effect.isFailure(request("child", "/api/profile", guest))).toBe(true);
            expect(yield* Effect.isFailure(request("copy"))).toBe(true);
            for (const path of [
                "//elsewhere.example",
                "/api/%2e%2e/api/me",
                "/api/../api/me",
                "/api/redirect",
                "/private",
            ])
                expect(yield* Effect.isFailure(request("fixed", path))).toBe(true);
            expect(yield* request("pair")).toBe(
                "GET https://profiles.example/api/profile/a |GET https://profiles.example/api/profile/b "
            );
            expect(yield* request("socket", "/api/socket")).toBe("Unavailable:0,1,255");
            expect(yield* Effect.isFailure(request("socket", "/other"))).toBe(true);
            expect(yield* Effect.isFailure(request("socket", "/api/socket", guest))).toBe(true);
            expect(yield* Effect.isFailure(request("disabled", "/api/socket"))).toBe(true);
            expect(yield* Effect.isFailure(request("watch", "/api/revoked"))).toBe(true);
            expect(sockets).toEqual([
                "wss://profiles.example/api/socket",
                "wss://profiles.example/api/revoked",
            ]);
            // The object still grants this row to its owner. Narrow the outer
            // policy without changing the deployed code or the stored record.
            const restricted = {
                ...api,
                policy: {
                    objects: {
                        select: [
                            sub("visible", {
                                from: { source: { objectType: "Account" }, binding: "c" },
                                where: eq(field("c", "id"), literal("public")),
                                select: ["id", "owner", "egress", "vault"].map((k) =>
                                    selectField(k, field("c", k))
                                ),
                            }),
                        ],
                    },
                    functions: [{ function: "request", check: literal(true) }],
                },
            };
            yield* host.deploy(name, build({ ...module, ontology: restricted }), install);
            const after = yield* (yield* host.bind(name, restricted)).get({ user: "alice" });
            expect(yield* Effect.isFailure(request("local", "/api/profile", after))).toBe(true);
            expect(yield* Effect.isFailure(request("child", "/api/profile", after))).toBe(true);
            expect(yield* request("fixed", "/api/profile", after)).toBe(
                "POST https://profiles.example/api/profile hello"
            );
            expect(requests).toHaveLength(7);
            expect(signals.every((signal) => signal.aborted)).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: service })))
    );
}, 20000);
