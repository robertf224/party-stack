import { connectModule } from "@party-stack/connect/server";
import { requestBudget } from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, makeInstancePool } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { makeReplica } from "@party-stack/ontology-replica";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, Runtime, type PlatformEgress } from "@party-stack/runtime";
import { Effect, Exit, Scope, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { makeFoundryAdapter } from "./backend.js";

const baseUrl = "https://stack.example";
const ontologyId = "example";
const select = { objectTypeNames: ["Task"], actionTypeNames: [], functionNames: [] };
const { connections } = connectModule({
    serviceUser: "issuer",
    manage: eq(user(), literal("admin")),
    use: literal(true),
    instances: [
        {
            id: "org",
            title: "Example",
            service: "foundry",
            instanceUrl: baseUrl,
            webSocketAuthentication: "bearer-subprotocol",
            apiKey: { identity: { path: "/identity" } },
        },
    ],
    egress: {
        api: {
            objectType: "ApiKeyConnection",
            serviceInstance: "org",
            pathPrefix: "/api",
            methods: ["GET", "POST"],
            webSocket: true,
        },
    },
});
const task = {
    rid: "test-task",
    apiName: "Task",
    displayName: "Task",
    pluralDisplayName: "Tasks",
    primaryKey: "id",
    titleProperty: "id",
    properties: {
        id: { rid: "test-id", dataType: { type: "string" } },
    },
};

class Peer extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    registrations: string[][] = [];
    message(value: unknown) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
    }
    send(text: string) {
        const message = JSON.parse(text) as { id: string; requests: { objectSet: { objectType: string } }[] };
        this.registrations.push(message.requests.map((r) => r.objectSet.objectType));
        queueMicrotask(() =>
            this.message({
                type: "subscribeResponses",
                id: message.id,
                responses: message.requests.map((r) => ({ type: "success", id: r.objectSet.objectType })),
            })
        );
    }
    refresh() {
        this.message({ type: "refreshObjectSet", id: "Task", objectType: "Task" });
    }
    close() {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
    }
}

const fixture = Effect.fnUntraced(function* () {
    const peers: Peer[] = [];
    const handshakes: unknown[] = [];
    const requests: { path: string; header: string | null }[] = [];
    const network: PlatformEgress = {
        version: "test",
        allow: [{ origin: baseUrl, pathPrefix: "/", methods: ["POST", "GET"], webSocket: true }],
        fetch: (req) =>
            Effect.sync(() => {
                const path = new URL(req.url).pathname;
                const header = req.headers.get("authorization");
                requests.push({ path, header });
                if (path === "/identity")
                    return Response.json({ sub: header === "Bearer b" ? "other" : "example" });
                if (path.endsWith("/getFullMetadataBatch"))
                    return Response.json({ data: [{ objectType: task, linkTypes: [] }] });
                if (path.endsWith("/loadObjects") || path.endsWith("/load"))
                    return Response.json({
                        data: [{ __apiName: "Task", __primaryKey: "hello", id: "hello" }],
                    });
                return Response.json({ data: [] });
            }),
        createWebSocket: (url, handshake) =>
            Effect.sync(() => {
                handshakes.push([url, handshake]);
                const peer = new Peer();
                peers.push(peer);
                return peer as unknown as WebSocket;
            }),
    };
    const host = yield* makeHost({
        installation: {
            authenticate: (proof: string) => Effect.succeed(proof === "proof" ? "issuer" : undefined),
            authorize: () => Effect.succeed(true),
        },
        loadJavaScript: loadTrustedJavaScript,
    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
    yield* host.deploy("accounts", build(connections), { credential: "proof" });
    const binding = yield* host.bind("accounts", connections.ontology);
    const admin = yield* binding.get({ user: "admin" });
    const enroll = Effect.fnUntraced(function* (user: string, token: string) {
        const owner = yield* binding.get({ user });
        const apiKey = yield* owner.backend.encrypted!.encrypt!({
            actionType: "connectApiKey",
            parameter: "apiKey",
            value: token,
        });
        const receipt = yield* owner.backend.applyAction({
            id: crypto.randomUUID(),
            name: "connectApiKey",
            parameters: { serviceInstanceId: "org", apiKey },
        });
        const { connectionId } = receipt.result as { connectionId: string };
        const approve = (allow: string[]) =>
            admin.backend.applyAction({
                id: crypto.randomUUID(),
                name: "setApiKeyAccess",
                parameters: { connection: connectionId, allow },
            });
        yield* approve(["api"]);
        const ref = {
            egress: "api",
            source: { objectType: "ApiKeyConnection", property: "access", primaryKey: connectionId },
        };
        const options = {
            baseUrl,
            ontologyId,
            egress: yield* owner.egress!.open(ref),
            context: { user },
            select,
            requestBudget: requestBudget(1),
        };
        const adapter = yield* makeFoundryAdapter(options);
        return { connectionId, options, adapter, ref, revoke: approve([]) };
    });
    return { peers, requests, handshakes, enroll, binding };
});
const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | Platform>) =>
    Effect.runPromise(
        program.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout(8000))
    );
test("a real metadata replica compiles a Foundry adapter from a hosted connection without a raw token", async () => {
    await run(
        Effect.gen(function* () {
            const { requests, enroll, peers } = yield* fixture();
            const { connectionId, adapter, options } = yield* enroll("alice", "a");
            const runtime = yield* (yield* Platform).acquire({ owner: "alice", namespace: connectionId });
            const replica = yield* makeReplica({ ...adapter, live: false }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            expect(replica.ir.objectTypes.map((t) => t.name)).toEqual(["Task"]);
            const backend = yield* adapter.backend(replica.ir);
            expect(backend.requestBudget).toBe(options.requestBudget);
            expect(adapter.definition.meta.requestBudget).toBe(backend.requestBudget);
            const snapshot = yield* backend.query(objectSubset("Task"));
            expect(snapshot.rows.map((row) => row.key)).toEqual(["hello"]);
            expect(requests.some((r) => r.path.endsWith("/getFullMetadataBatch"))).toBe(true);
            expect(requests.every((r) => r.header === "Bearer a")).toBe(true);
            expect(peers).toEqual([]);
            const httpOnly = yield* makeFoundryAdapter({ ...options, watch: false });
            expect((yield* httpOnly.backend(replica.ir)).watch).toBeUndefined();
        })
    );
}, 15000);

test("overlapping data generations share only their own account's live registration and close on release or revocation", async () => {
    await run(
        Effect.gen(function* () {
            const { enroll, peers, handshakes } = yield* fixture();
            const alice = yield* enroll("alice", "a");
            const other = yield* enroll("ben", "b");
            const ir = yield* pull(alice.adapter.definition.meta, select);
            const watch = objectDocument(objectSubset("Task"));
            const first = yield* Scope.fork(yield* Effect.scope);
            const second = yield* Scope.fork(yield* Effect.scope);
            const open = Effect.fnUntraced(function* (account: typeof alice, scope: Scope.Scope) {
                const backend = yield* account.adapter.backend(ir).pipe(Scope.provide(scope));
                return yield* backend.watch!(watch)!.pipe(Scope.provide(scope));
            });
            const a = yield* open(alice, first);
            const b = yield* open(alice, second);
            expect(peers).toHaveLength(1);
            expect(peers[0]!.registrations).toEqual([["Task"]]);
            peers[0]!.refresh();
            for (const s of [a, b]) expect((yield* Stream.runHead(s))._tag).toBe("Some");
            yield* Scope.close(first, Exit.void);
            expect(peers[0]!.readyState).toBe(1);
            const c = yield* open(other, yield* Effect.scope);
            const url =
                "wss://stack.example/api/v2/ontologySubscriptions/ontologies/example/streamSubscriptions";
            expect(handshakes).toEqual([
                [url, { protocols: ["Bearer-a"] }],
                [url, { protocols: ["Bearer-b"] }],
            ]);
            yield* alice.revoke;
            peers[0]!.refresh();
            expect(yield* Effect.isFailure(Stream.runHead(b))).toBe(true);
            expect(peers[0]!.readyState).toBe(3);
            expect(peers[1]!.readyState).toBe(1);
            peers[1]!.refresh();
            expect((yield* Stream.runHead(c))._tag).toBe("Some");
            yield* Scope.close(second, Exit.void);
            const last = yield* Scope.fork(yield* Effect.scope);
            const fresh = yield* enroll("alice", "new");
            yield* open(fresh, last);
            yield* Scope.close(last, Exit.void);
            expect(peers.at(-1)!.readyState).toBe(3);
        })
    );
}, 15000);

test("the connection instance owns the grant across two overlapping request scopes", async () => {
    await run(
        Effect.gen(function* () {
            const { binding, enroll, peers, requests } = yield* fixture();
            const { connectionId, ref } = yield* enroll("alice", "a");
            const other = yield* enroll("alice", "b");
            // One pool within a verified user and deployment. Opening the grant
            // inside its acquisition keeps it independent of the first caller.
            let opens = 0;
            const pool = yield* makeInstancePool(
                Effect.fnUntraced(function* (key: string) {
                    opens++;
                    const accounts = yield* binding.get({ user: "alice" });
                    const egress = yield* accounts.egress!.open({
                        ...ref,
                        source: { ...ref.source, primaryKey: key },
                    });
                    return yield* makeFoundryAdapter({
                        baseUrl,
                        ontologyId,
                        egress,
                        context: accounts.context,
                        select,
                    });
                }),
                { idleRetentionMs: 60000 }
            );
            const first = yield* Scope.fork(yield* Effect.scope);
            const second = yield* Scope.fork(yield* Effect.scope);
            const [a, b] = yield* Effect.all(
                [
                    pool.get(connectionId).pipe(Scope.provide(first)),
                    pool.get(connectionId).pipe(Scope.provide(second)),
                ],
                { concurrency: "unbounded" }
            );
            expect(opens).toBe(1);
            expect(a).toBe(b);
            expect(yield* pool.get(other.connectionId)).not.toBe(a);
            const ir = yield* pull(a.definition.meta, select);
            const watch = objectDocument(objectSubset("Task"));
            const subscribe = Effect.fnUntraced(function* (adapter: typeof a) {
                const backend = yield* adapter.backend(ir);
                return yield* backend.watch!(watch)!;
            });
            yield* subscribe(a).pipe(Scope.provide(first));
            const events = yield* subscribe(b).pipe(Scope.provide(second));
            yield* Scope.close(first, Exit.void);
            expect(peers).toHaveLength(1);
            peers[0]!.refresh();
            expect((yield* Stream.runHead(events))._tag).toBe("Some");
            yield* Scope.close(second, Exit.void);
            // Retaining the idle adapter does not pay to retain a WebSocket.
            expect(peers[0]!.readyState).toBe(3);
            expect(yield* pool.get(connectionId)).toBe(a);
            yield* subscribe(a);
            expect(peers[1]!.readyState).toBe(1);
            yield* pool.invalidate(connectionId);
            expect(peers[1]!.readyState).toBe(3);
            const count = requests.length;
            const released = yield* a.backend(ir);
            expect(yield* Effect.isFailure(released.query(objectSubset("Task")))).toBe(true);
            expect(requests).toHaveLength(count);
            expect(yield* pool.get(connectionId)).not.toBe(a);
        })
    );
}, 15000);
