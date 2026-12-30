import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { egressProvider, adapterProvider } from "@party-stack/ontology-host";
import { makeHost, type EgressProvider } from "@party-stack/ontology-host";
import { adapter, implementation as makeImplementation, provide, egress } from "@party-stack/ontology-spec";
import { eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { durableObjectProvider } from "../src/hosting.js";
import { api, imports, inventory, release, vault, audit } from "./egressFixture.js";
import type { HostedEgress } from "./hosted.js";

const namespace = (env as unknown as { HOSTED_EGRESS: DurableObjectNamespace<HostedEgress> }).HOSTED_EGRESS;
const saved = egress("saved", { pathPrefix: "/api", webSocket: true });
const module = provide(
    adapter(makeImplementation(api, { imports }), "reader", {
        imports: { audit, directory: egress("directory", { pathPrefix: "/api", methods: ["POST"] }) },
    }),
    {
        saved,
        vault: provide(adapter(vault, "inventory"), { saved }),
        inventory: provide(adapter(inventory, "inventory"), { saved }),
    }
);
const graph = build(module);
const account = { id: "external", owner: "alice", egress: { egress: "saved" } };

it("a hosted function uses private and projected grants without trusting the object's URL, account or extra read permissions", async () => {
    const requests: string[] = [];
    const signals: AbortSignal[] = [];
    const sockets: string[] = [];
    const service: EgressProvider = {
        createWebSocket: (url, grant) =>
            Effect.sync(() => {
                sockets.push(grant.source!.primaryKey + " " + url);
                const pair = new WebSocketPair();
                const client = pair[0];
                const server = pair[1];
                client.accept();
                server.binaryType = "arraybuffer";
                server.accept();
                let revoked = false;
                server.addEventListener("message", (event) => {
                    if (url.endsWith("/revoked")) revoked = true;
                    server.send(event.data);
                    if (typeof event.data !== "string") server.send("private buffered data");
                });
                server.addEventListener("close", () => server.close());
                const check = Effect.suspend(() =>
                    revoked
                        ? Effect.fail(
                              new BackendError({
                                  kind: "Unauthenticated",
                                  operation: "test",
                                  message: "Revoked.",
                                  retryable: false,
                              })
                          )
                        : Effect.void
                );
                return { socket: client, check };
            }),
        version: "1",
        origin: "https://profiles.example",
        fetch: Effect.fnUntraced(function* (request, grant) {
            expect(request.redirect).toBe("manual");
            // Some Workers compatibility dates omit the credentials field.
            expect([undefined, "omit"]).toContain(request.credentials);
            expect(request.headers.has("authorization")).toBe(false);
            if (request.url.endsWith("/redirect")) return Response.redirect("https://other.example");
            signals.push(request.signal);
            const body = yield* Effect.promise(() => request.text());
            const value = [
                grant.principal.user,
                grant.source?.primaryKey ?? "fixed",
                request.method,
                request.url,
                body,
            ].join(" ");
            requests.push(value);
            return new Response(value);
        }),
    };
    await Effect.runPromise(
        Effect.gen(function* () {
            const host = yield* makeHost({
                providers: [
                    egressProvider("directory", service),
                    egressProvider("saved", {
                        ...service,
                        source: { objectType: "Account", property: "egress" },
                    }),
                    adapterProvider("reader", durableObjectProvider(namespace, release.id)),
                    adapterProvider("inventory", {
                        version: "1",
                        open: ({ partition, ontology: ir }) =>
                            Effect.succeed(
                                makeOntologyBackend({
                                    ir,
                                    sourceId: partition.namespace,
                                    name: "inventory",
                                    networks: [],
                                    scan: () =>
                                        Effect.succeed({
                                            rows:
                                                ir.id === "vault"
                                                    ? [{ key: "nested", value: { ...account, id: "nested" } }]
                                                    : [{ key: account.id, value: account }],
                                            complete: true,
                                        }),
                                    action: () => undefined,
                                    executeFunction: () => Effect.die("no functions"),
                                })
                            ),
                    }),
                ],
            });
            const name = crypto.randomUUID();
            yield* host.deploy(name, graph);
            const binding = yield* host.bind(name, api);
            const alice = yield* binding.get({ user: "alice" });
            const guest = yield* binding.get({ user: "guest" });
            yield* alice.backend.applyAction({
                name: "add",
                id: "new",
                parameters: { ...account, id: "local" },
            });
            const record = { name: "record", id: "record", parameters: {} };
            const receipt = yield* alice.backend.applyAction(record);
            expect(receipt.result).toBe("alice fixed POST https://profiles.example/audit recorded");
            expect(
                alice.backend.actionCapabilities?.find((entry) => entry.name === record.name)
                    ?.supportsIdempotency ?? alice.backend.supportsIdempotency
            ).toBe(false);
            expect(requests.splice(0)).toEqual([receipt.result]);
            const request = (mode: string, path = "/api/profile", user = alice) =>
                user.backend.executeFunction("request", { mode, path });
            expect(yield* request("fixed")).toBe(
                "alice fixed POST https://profiles.example/api/profile hello"
            );
            expect(yield* request("import")).toBe("alice external GET https://profiles.example/api/profile ");
            expect(yield* request("child")).toBe("alice nested GET https://profiles.example/api/profile ");
            expect(yield* request("local")).toBe("alice local GET https://profiles.example/api/profile ");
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
                "alice local GET https://profiles.example/api/profile/a |alice local GET https://profiles.example/api/profile/b "
            );
            expect(yield* request("socket", "/api/socket")).toBe("Unavailable:0,1,255");
            expect(yield* Effect.isFailure(request("socket", "/other"))).toBe(true);
            expect(yield* Effect.isFailure(request("socket", "/api/socket", guest))).toBe(true);
            expect(yield* Effect.isFailure(request("disabled", "/api/socket"))).toBe(true);
            expect(yield* Effect.isFailure(request("socket", "/api/revoked"))).toBe(true);
            expect(sockets).toEqual([
                "local wss://profiles.example/api/socket",
                "local wss://profiles.example/api/revoked",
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
            yield* host.deploy(name, build({ ...module, ontology: restricted }));
            const after = yield* (yield* host.bind(name, restricted)).get({ user: "alice" });
            expect(yield* Effect.isFailure(request("local", "/api/profile", after))).toBe(true);
            expect(yield* Effect.isFailure(request("child", "/api/profile", after))).toBe(true);
            expect(yield* request("fixed", "/api/profile", after)).toBe(
                "alice fixed POST https://profiles.example/api/profile hello"
            );
            expect(requests).toHaveLength(7);
            expect(signals.every((signal) => signal.aborted)).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 20000);
