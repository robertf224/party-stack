import { makeFoundryAdapter } from "@party-stack/foundry-ontology";
import { pull } from "@party-stack/ontology-backend/meta";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost } from "@party-stack/ontology-host";
import { egress } from "@party-stack/ontology-spec";
import { decodeGraph, nodeContract } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, Runtime, RuntimeError, RuntimePartition } from "@party-stack/runtime";
import { DurableObject } from "cloudflare:workers";
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import { makeDurableObjectRuntime, workerExecutor, workerWebSocket } from "../src/index.js";
import source from "../temp/upstream.graph.js";

const origin = "https://stack.example";
const select = { objectTypeNames: ["Task"], actionTypeNames: [], functionNames: [] };
const task = {
    rid: "test-task",
    apiName: "Task",
    displayName: "Task",
    pluralDisplayName: "Tasks",
    primaryKey: "id",
    titleProperty: "id",
    properties: { id: { rid: "test-id", dataType: { type: "string" } } },
};

// The provider at the far end of an actual Workers fetch upgrade. No device
// credential, public internet, or login is required to exercise this path.
class Upstream {
    registrations = 0;
    logins = 0;
    peers: WebSocket[] = [];
    fetch = (request: Request) =>
        Effect.sync(() => {
            if (request.headers.get("authorization") !== "Bearer fixture")
                throw new Error("Missing HTTP grant");
            const path = new URL(request.url).pathname;
            if (path === "/identity") {
                this.logins++;
                return Response.json({ sub: "example" });
            }
            if (path.endsWith("/getFullMetadataBatch"))
                return Response.json({ data: [{ objectType: task, linkTypes: [] }] });
            return Response.json({ data: [] });
        });
    createWebSocket = workerWebSocket(async (request) => {
        if (
            request.headers.get("sec-websocket-protocol") !== "Bearer-fixture" ||
            request.headers.has("authorization") ||
            request.redirect !== "manual"
        )
            throw new Error("Missing socket grant");
        const { 0: client, 1: peer } = new WebSocketPair();
        peer.accept();
        this.peers.push(peer);
        peer.addEventListener("message", ({ data }) => {
            const message = JSON.parse(String(data)) as {
                id: string;
                requests: { objectSet: { objectType: string } }[];
            };
            this.registrations += message.requests.length;
            peer.send(
                JSON.stringify({
                    type: "subscribeResponses",
                    id: message.id,
                    responses: message.requests.map((r) => ({ type: "success", id: r.objectSet.objectType })),
                })
            );
        });
        peer.addEventListener("close", () => peer.close());
        return new Response(null, { status: 101, webSocket: client });
    });
}

const start = Effect.fnUntraced(function* (
    storage: DurableObjectStorage,
    loader: WorkerLoader,
    upstream: Upstream
) {
    // This fixture has one durable account per DO. A production keyring
    // would be supplied through Workers secrets and retained across boots.
    const key = yield* Effect.promise(() =>
        crypto.subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, ["encrypt", "decrypt"])
    );
    let wake: Effect.Effect<void, RuntimeError> = Effect.die(new Error("Account store was never opened."));
    const account = Layer.effect(
        Runtime,
        Effect.gen(function* () {
            const { owner, namespace } = yield* RuntimePartition;
            const runtime = yield* makeDurableObjectRuntime({
                storage,
                owner,
                namespace,
                encryptionKeyring: {
                    active: Effect.succeed({ id: "fixture", key }),
                    get: (id) => Effect.succeed(id === "fixture" ? key : undefined),
                },
            }).pipe(Effect.mapError((cause) => new RuntimeError({ operation: "open", cause })));
            wake = runtime.scheduler.wake;
            return runtime;
        })
    );
    const platform = Platform.layer(MemoryRuntime.layer, {
        executor: workerExecutor({ loader, compatibilityDate: "2026-08-27" }),
        egress: {
            version: "1",
            allow: [egress(origin, { webSocket: true, methods: ["GET", "POST"] })],
            fetch: upstream.fetch,
            createWebSocket: upstream.createWebSocket,
        },
    }).pipe(Platform.withStorage("account", Platform.layer(account)));
    const host = yield* makeHost({
        installation: {
            authenticate: (proof: string) => Effect.succeed(proof === "fixture" ? "issuer" : undefined),
            authorize: () => Effect.succeed(true),
        },
    }).pipe(Effect.provideContext(yield* Layer.build(platform)));
    const graph = decodeGraph(source);
    yield* host.deploy("account", graph, { credential: "fixture" });
    const binding = yield* host.bind("account", nodeContract(graph).ontology);
    const alice = yield* binding.get({ user: "alice" });
    const operator = yield* binding.get({ user: "operator" });
    const allow = (connection: string, enabled: boolean) =>
        operator.backend.applyAction({
            name: "setApiKeyAccess",
            id: crypto.randomUUID(),
            parameters: { connection, allow: enabled ? ["api"] : [] },
        });
    const scope = yield* Effect.scope;
    const open = yield* Effect.cached(
        Effect.gen(function* () {
            const { rows } = yield* alice.backend.query(objectSubset("ApiKeyConnection"));
            let connection = rows[0]?.key;
            if (!connection) {
                const apiKey = yield* alice.backend.encrypted!.encrypt!({
                    actionType: "connectApiKey",
                    parameter: "apiKey",
                    value: "fixture",
                });
                const receipt = yield* alice.backend.applyAction({
                    name: "connectApiKey",
                    id: crypto.randomUUID(),
                    parameters: { serviceInstanceId: "org", apiKey },
                });
                connection = (receipt.result as { connectionId: string }).connectionId;
                yield* allow(connection, true);
            }
            if (typeof connection !== "string") throw new Error("Expected a saved account.");
            const api = yield* alice.egress!.open({
                egress: "api",
                source: { objectType: "ApiKeyConnection", primaryKey: connection, property: "access" },
            });
            const adapter = yield* makeFoundryAdapter({
                baseUrl: origin,
                ontologyId: "example",
                egress: api,
                context: alice.context,
                select,
            });
            const ir = yield* pull(adapter.definition.meta, select);
            const backend = yield* adapter.backend(ir);
            const watch = backend.watch!(objectDocument(objectSubset("Task")))!;
            return { connection, watch, revoke: allow(connection, false) };
        }).pipe(Scope.provide(scope))
    );
    return { wake, open };
});
const ready = (ctx: DurableObjectState, loader: WorkerLoader, upstream: Upstream, scope: Scope.Closeable) =>
    Effect.runPromise(start(ctx.storage, loader, upstream).pipe(Scope.provide(scope)));

// Test-only RPCs put each consumer in a separate request. Only the grant
// authority and the adapter live for the entire activation.
export class ConnectionTest extends DurableObject<{ LOADER: WorkerLoader }> {
    readonly #upstream = new Upstream();
    readonly #scope = Scope.makeUnsafe();
    readonly #listeners = new Map<string, { close: () => Promise<void>; next: () => Promise<boolean> }>();
    readonly #ready = this.ctx.blockConcurrencyWhile(() =>
        ready(this.ctx, this.env.LOADER, this.#upstream, this.#scope)
    );
    async alarm() {
        await Effect.runPromise((await this.#ready).wake);
    }
    async #open() {
        return Effect.runPromise((await this.#ready).open);
    }
    async boot() {
        const { connection } = await this.#open();
        return { connection, logins: this.#upstream.logins };
    }
    async watch() {
        const { watch } = await this.#open();
        const id = crypto.randomUUID();
        const scope = await Effect.runPromise(Scope.fork(this.#scope));
        const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
        try {
            const events = await Effect.runPromise(Scope.provide(watch, scope));
            this.#listeners.set(id, {
                close,
                next: () =>
                    Effect.runPromise(
                        Stream.runHead(events).pipe(
                            Effect.map((v) => v._tag === "Some"),
                            Effect.catch(() => Effect.succeed(false)),
                            Effect.timeout(3000)
                        )
                    ),
            });
            return id;
        } catch (error) {
            await close();
            throw error;
        }
    }
    async stop(id: string) {
        const listener = this.#listeners.get(id);
        this.#listeners.delete(id);
        await listener?.close();
    }
    crash() {
        this.ctx.abort("Intentional crash during a connection watch");
    }
    async revoke() {
        await Effect.runPromise((await this.#open()).revoke);
    }
    async refresh(id: string) {
        const listener = this.#listeners.get(id);
        if (!listener) return false;
        this.#upstream.peers
            .at(-1)!
            .send(JSON.stringify({ type: "refreshObjectSet", id: "Task", objectType: "Task" }));
        return listener.next();
    }
    status() {
        const { registrations, peers } = this.#upstream;
        return {
            registrations,
            sockets: peers.length,
            active: peers.filter((peer) => peer.readyState === 1).length,
            listeners: this.#listeners.size,
        };
    }
}
