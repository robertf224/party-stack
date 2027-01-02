import { connectModule } from "@party-stack/connect/server";
import { queryData, readObjects, BackendError } from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { objectDocument, queryMaterializer } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { adapterProvider, makeHost, makeInstancePool } from "@party-stack/ontology-host";
import { loadTrustedJavaScript } from "@party-stack/ontology-host/node";
import { makeReplica } from "@party-stack/ontology-replica";
import {
    adapter,
    compose,
    owned,
    implementOntology,
    provide,
    schema as s,
    type EgressReference,
} from "@party-stack/ontology-spec";
import { SourcedEgressReference, SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { createOntology } from "@party-stack/ontology-spec/program";
import { compileQuery, queryBuilder, eq as equal } from "@party-stack/ontology-spec/query";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build, moduleFingerprint } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, Runtime, type PlatformEgress } from "@party-stack/runtime";
import { Effect, Exit, Scope, Stream, Schema, Queue } from "effect";
import { expect, test } from "vite-plus/test";
import { makeFoundryAdapter } from "./backend.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

const baseUrl = "https://stack.example";
const ontologyId = "example";
const select = { objectTypeNames: ["Task"], actionTypeNames: [], functionNames: [] };
const { connections } = provide(connectModule, {
    manage: eq(user(), literal("admin")),
    use: literal(true),
    useShared: literal(true),
    egress: {
        api: {
            objectType: "ApiKeyConnection",
            serviceInstance: "org",
            pathPrefix: "/api",
            methods: ["GET", "POST"],
            webSocket: true,
        },
    },
    serviceUser: "issuer",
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
    readonly closed = new Promise<void>((resolve) =>
        this.addEventListener("close", () => resolve(), { once: true })
    );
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

// Installation approves a connector. Each published reference chooses an
// account and ontology, whose schema the adapter can discover only on open.
const remote = adapter("foundry", {
    imports: { api: s.egressReference(), ontologyId: s.string() },
    run: "foundry",
});
const directory = s.ontology({
    id: "directory",
    user: s.optional(s.string()),
    objectTypes: {
        Source: s.objectType({
            primaryKey: "account",
            properties: { account: s.string(), data: s.ontologyReference() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        publish: s.actionType({
            parameters: { account: s.string(), api: s.egressReference("api"), ontologyId: s.string() },
            program: ({ account, api, ontologyId }) => [
                createObject("Source", { account, data: createOntology(remote, { api, ontologyId }) }),
            ],
        }),
    }),
});
const workspaceModule = provide(
    owned(
        compose({
            id: "workspace",
            imports: { connections, directory: implementOntology(directory) },
        })
    ),
    { foundry: remote }
);
const fixture = Effect.fnUntraced(function* (types: readonly (typeof task)[] = [task]) {
    const peers: Peer[] = [];
    let currentId = "hello";
    const metadata: boolean[] = [];
    const handshakes: unknown[] = [];
    const requests: { path: string; header: string | null }[] = [];
    const network: PlatformEgress = {
        version: "test",
        allow: [
            { delegation: true, origin: baseUrl, pathPrefix: "/", methods: ["POST", "GET"], webSocket: true },
        ],
        fetch: (req) =>
            Effect.gen(function* () {
                const path = new URL(req.url).pathname;
                const header = req.headers.get("authorization");
                requests.push({ path, header });
                if (path === "/identity")
                    return Response.json({ sub: header === "Bearer b" ? "other" : "example" });
                if (path.endsWith("/getFullMetadataBatch")) {
                    const body = yield* Effect.promise(() => req.json());
                    metadata.push(
                        Schema.decodeUnknownSync(Schema.Struct({ includeLinkTypes: Schema.Boolean }))(body)
                            .includeLinkTypes
                    );
                    return Response.json({
                        data: types.map((objectType) => ({ objectType, linkTypes: [] })),
                    });
                }
                if (path.endsWith("/loadObjects") || path.endsWith("/load"))
                    return Response.json({
                        data: [{ __apiName: "Task", __primaryKey: currentId, id: currentId }],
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
    const opens: string[] = [];
    const host = yield* makeHost({
        providers: [
            adapterProvider("foundry", {
                version: "1",
                open: Effect.fnUntraced(function* ({ env, egress, principal }) {
                    const client = yield* egress.open(env.api as EgressReference);
                    opens.push(String(principal.user));
                    return yield* makeFoundryAdapter({
                        baseUrl,
                        ontologyId: String(env.ontologyId),
                        egress: client,
                        context: principal,
                        select: { ...select, objectTypeNames: types.map((t) => t.apiName) },
                    });
                }),
            }),
        ],
        installation: {
            authenticate: (proof: string) => Effect.succeed(proof === "proof" ? "issuer" : undefined),
            authorize: () => Effect.succeed(true),
        },
        loadJavaScript: loadTrustedJavaScript,
    }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: network })));
    yield* host.deploy("accounts", build(workspaceModule), { credential: "proof" });
    const binding = yield* host.bind("accounts", workspaceModule.ontology);
    const admin = yield* binding.get({ user: "admin" });
    const enroll = Effect.fnUntraced(function* (user: string, token: string, shared = false) {
        const owner = yield* binding.get({ user });
        const apiKey = yield* owner.backend.encrypted!.encrypt!({
            actionType: "connectApiKey",
            parameter: "apiKey",
            value: token,
        });
        const receipt = yield* owner.backend.applyAction({
            id: crypto.randomUUID(),
            name: "connectApiKey",
            parameters: { serviceInstanceId: "org", apiKey, shared },
        });
        const { connectionId } = receipt.result as { connectionId: string };
        const approve = (allow: string[]) =>
            admin.backend.applyAction({
                id: crypto.randomUUID(),
                name: "setApiKeyAccess",
                parameters: { connection: connectionId, allow },
            });
        // Use the actual issued handle, including its source. Knowing an id
        // alone must not be enough to open an account's upstream connection.
        const query = compileQuery(
            queryBuilder<typeof connections.ontology.Type>()
                .from({ c: "ApiKeyConnection" })
                .where(({ c }) => equal(c.id, connectionId))
                .select(({ c }) => ({ access: c.access })),
            { ir: owner.ir }
        );
        const grant = Effect.fnUntraced(function* () {
            yield* approve(["api"]);
            const [record] = Schema.decodeUnknownSync(
                Schema.NonEmptyArray(
                    Schema.Struct({ access: Schema.Struct({ api: SourcedEgressReference }) })
                )
            )(query.unwrap(yield* queryData(owner.backend, query.document)));
            return record.access.api;
        });
        const ref = yield* grant();
        const options = {
            baseUrl,
            ontologyId,
            egress: yield* owner.egress!.open(ref),
            context: { user },
            select,
            maxConcurrentRequests: 1,
        };
        const adapter = yield* makeFoundryAdapter(options);
        return { connectionId, options, adapter, ref, revoke: approve([]), reapprove: grant() };
    });
    return {
        peers,
        requests,
        handshakes,
        enroll,
        binding,
        metadata,
        opens,
        setTask: (id: string) => {
            currentId = id;
        },
    };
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
            expect(backend.requestBudget?.concurrency).toBe(options.maxConcurrentRequests);
            expect(adapter.definition.meta.requestBudget).toBe(backend.requestBudget);
            const snapshot = yield* readObjects(backend, objectSubset("Task"));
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
            // A warm registration can accept another subscriber without
            // sending a frame. Reuse must not bypass the grant.
            expect(yield* Effect.isFailure(open(alice, yield* Effect.scope))).toBe(true);
            expect(peers[0]!.registrations).toEqual([["Task"]]);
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
            const { ref } = yield* enroll("alice", "a");
            const other = yield* enroll("alice", "b");
            const address = { user: "alice", ontologyId, access: ref };
            // One pool within a deployment and provider origin. Open from the
            // verified identity and the sourced handle, never a caller's view.
            let opens = 0;
            const pool = yield* makeInstancePool(
                Effect.fnUntraced(function* ({ user, access, ontologyId }: typeof address) {
                    opens++;
                    const accounts = yield* binding.get({ user });
                    const egress = yield* accounts.egress!.open(access);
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
                    pool.get(address).pipe(Scope.provide(first)),
                    pool.get({ access: { ...ref }, ontologyId, user: "alice" }).pipe(Scope.provide(second)),
                ],
                { concurrency: "unbounded" }
            );
            expect(opens).toBe(1);
            expect(a).toBe(b);
            const before = requests.length;
            expect(yield* Effect.isFailure(pool.get({ ...address, user: "bob" }))).toBe(true);
            expect(requests).toHaveLength(before);
            expect(yield* pool.get({ ...address, ontologyId: "another" })).not.toBe(a);
            expect(yield* pool.get({ ...address, access: other.ref })).not.toBe(a);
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
            expect(yield* pool.get(address)).toBe(a);
            yield* subscribe(a);
            expect(peers[1]!.readyState).toBe(1);
            yield* pool.invalidate(address);
            expect(peers[1]!.readyState).toBe(3);
            const count = requests.length;
            const released = yield* a.backend(ir);
            expect(yield* Effect.isFailure(readObjects(released, objectSubset("Task")))).toBe(true);
            expect(requests).toHaveLength(count);
            expect(yield* pool.get(address)).not.toBe(a);
        })
    );
}, 15000);

const sharedWatch = async (idleRetentionMs: number) => {
    await run(
        Effect.gen(function* () {
            const { binding, peers, enroll, setTask, metadata, requests } = yield* fixture();
            const { ref, revoke } = yield* enroll("alice", "a");
            const platform = yield* Platform;
            const address = { user: "alice", access: ref, ontologyId };
            let activations = 0;
            const pool = yield* makeInstancePool(
                Effect.fnUntraced(function* (key: typeof address) {
                    const view = yield* binding.get({ user: key.user });
                    const egress = yield* view.egress!.open(key.access);
                    const adapter = yield* makeFoundryAdapter({
                        baseUrl,
                        ontologyId: key.ontologyId,
                        egress,
                        context: view.context,
                        select,
                        maxConcurrentRequests: 1,
                    });
                    const runtime = yield* platform.acquire({
                        owner: key.user,
                        namespace: moduleFingerprint(["deployment", baseUrl, key]),
                    });
                    activations++;
                    const replica = yield* makeReplica({
                        ...adapter,
                        demand: { idleRetentionMs: 0 },
                    }).pipe(Effect.provideService(Runtime, runtime));
                    // The pool owns a trusted object. A new request can read
                    // complete coverage without touching the remote backend.
                    return (query: QueryDocument) =>
                        Stream.unwrap(
                            egress.check.pipe(
                                Effect.map(() => replica.liveQuery(query, { waitFor: "complete" }))
                            )
                        ).pipe(Stream.tap(() => egress.check));
                }),
                { idleRetentionMs }
            );
            const document = objectDocument(objectSubset("Task"), ["id"]);
            const observe = Effect.fnUntraced(function* () {
                const watch = yield* pool.get(address);
                const output = yield* Queue.unbounded<unknown, BackendError>();
                const material = queryMaterializer();
                yield* watch(document).pipe(
                    // Freshness can advance without a row change.
                    Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0),
                    Stream.runForEach((batch) => Queue.offer(output, material.update(batch).data.rows)),
                    Effect.tapCause((cause) => Queue.failCause(output, cause)),
                    Effect.forkScoped
                );
                return Queue.take(output);
            });
            const first = yield* Scope.fork(yield* Effect.scope);
            const second = yield* Scope.fork(yield* Effect.scope);
            const a = yield* observe().pipe(Scope.provide(first));
            expect(yield* a).toEqual([{ id: "hello" }]);
            const b = yield* observe().pipe(Scope.provide(second));
            expect(yield* b).toEqual([{ id: "hello" }]);
            expect(activations).toBe(1);
            expect(peers).toHaveLength(1);
            expect(peers[0]!.registrations).toEqual([["Task"]]);
            yield* Scope.close(first, Exit.void);
            expect(peers[0]!.readyState).toBe(1);
            setTask("next");
            peers[0]!.refresh();
            expect(yield* b).toEqual([{ id: "next" }]);
            let last = second;
            if (idleRetentionMs) {
                // Keep the replica alive with no active demand and miss an
                // edit on purpose. A fresh watch alone cannot recover it.
                yield* Scope.close(second, Exit.void);
                const old = peers[0]!;
                yield* Effect.promise(() => old.closed);
                expect(old.readyState).toBe(3);
                setTask("while-away");
                last = yield* Scope.fork(yield* Effect.scope);
                const c = yield* observe().pipe(Scope.provide(last));
                expect(yield* c).toEqual([{ id: "while-away" }]);
                expect(peers).toHaveLength(2);
                expect(peers[1]!.registrations).toEqual([["Task"]]);
                expect(activations).toBe(1);
            }
            yield* revoke;
            const count = requests.length;
            // The cache has a complete result. No I/O with Foundry is needed
            // either to answer from cache or to reject this request.
            const denied = yield* Effect.scoped(Effect.flip(Effect.flatten(observe())));
            expect(denied).toMatchObject({ kind: "NotFound", operation: "egress.open" });
            expect(requests).toHaveLength(count);
            expect(activations).toBe(1);
            yield* Scope.close(last, Exit.void);
            yield* Effect.promise(() => Promise.all(peers.map((peer) => peer.closed)));
            expect(peers.every((peer) => peer.readyState === 3)).toBe(true);
            // One object lookup and one link lookup for all consumers.
            expect(metadata).toHaveLength(2);
            expect(metadata).toEqual(expect.arrayContaining([false, true]));
        })
    );
};
test(
    "one replica holds the connection for overlapping live queries until the last request releases it",
    () => sharedWatch(0),
    15000
);
test(
    "a warm instance closes an idle socket and repairs the first completed read on return",
    () => sharedWatch(60_000),
    15000
);

test("a buffered watch event cannot be delivered under a revoked grant", async () => {
    await run(
        Effect.gen(function* () {
            const { enroll, peers, requests } = yield* fixture();
            const { adapter, revoke } = yield* enroll("alice", "a");
            const backend = yield* adapter.backend(yield* pull(adapter.definition.meta, select));
            const watch = backend.watch!(objectDocument(objectSubset("Task")))!;
            const slow = yield* watch;
            const fast = yield* watch;
            const count = requests.length;
            peers[0]!.refresh();
            // The fast reader witnesses the fan-out. Leave the slow reader's
            // copy queued across a change of policy.
            expect((yield* Stream.runHead(fast))._tag).toBe("Some");
            yield* revoke;
            const error = yield* Effect.flip(Stream.runHead(slow));
            expect(error.kind).toBe("NotFound");
            expect(error.operation).toBe("egress.open");
            expect(requests).toHaveLength(count);
        })
    );
}, 15000);

const publish = Effect.fnUntraced(function* (
    workspace: import("@party-stack/ontology-host").BoundOntology,
    credential: { connectionId: string; ref: EgressReference }
) {
    const account = credential.connectionId;
    yield* workspace.backend.applyAction({
        name: "publish",
        id: "publish-" + account,
        parameters: { account, api: credential.ref, ontologyId },
    });
    const sources = compileQuery(
        queryBuilder<typeof directory.Type>()
            .from({ source: "Source" })
            .where(({ source }) => equal(source.account, account))
            .select(({ source }) => ({ data: source.data })),
        { ir: workspace.ir }
    );
    const result = sources.unwrap(yield* queryData(workspace.backend, sources.document));
    const records = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ data: SourcedOntologyReference })))(
        result
    );
    const ref = records[0]!.data;
    expect(ref).toEqual({
        ontology: "foundry",
        id: expect.any(String),
        source: { objectType: "Source", primaryKey: account, property: "data" },
    });

    return ref;
});

test("an ontology reference opens a hosted adapter that multiplexes two object types on one authorized socket", async () => {
    await run(
        Effect.gen(function* () {
            const team = {
                ...task,
                rid: "test-team",
                apiName: "Team",
                displayName: "Team",
                pluralDisplayName: "Teams",
            };
            const { binding: root, enroll, peers, requests, opens, metadata } = yield* fixture([task, team]);
            const alice = yield* enroll("alice", "a");
            const workspace = yield* root.get({ user: "alice" });
            const denied = yield* root.get({ user: "ben" });
            const attempt = (api: EgressReference) =>
                denied.backend.applyAction({
                    id: crypto.randomUUID(),
                    name: "publish",
                    parameters: { account: "forged", api, ontologyId },
                });
            expect(yield* Effect.isFailure(attempt({ egress: "api" }))).toBe(true);
            expect(yield* Effect.isFailure(attempt(alice.ref))).toBe(true);
            const ref = yield* publish(workspace, alice);
            expect(opens).toEqual([]);
            const first = yield* Scope.fork(yield* Effect.scope);
            const second = yield* Scope.fork(yield* Effect.scope);
            const open = Effect.fnUntraced(function* (user: string) {
                const view = yield* root.get({ user });
                return yield* view.open(ref);
            });
            const [a, b] = yield* Effect.all(
                [Scope.provide(open("alice"), first), Scope.provide(open("alice"), second)],
                { concurrency: 2 }
            );
            expect(opens).toEqual(["alice"]);
            expect(a.ir.objectTypes.map((o) => o.name).sort()).toEqual(["Task", "Team"]);
            expect(a.ir.id).toBe("foundry");
            // One object type batch and one link batch across both opens.
            expect(metadata).toHaveLength(2);
            expect(metadata).toEqual(expect.arrayContaining([false, true]));
            expect(peers).toHaveLength(0);
            const watch = (type: string) => objectDocument(objectSubset(type));
            yield* Scope.provide(a.backend.watch!(watch("Task"))!, first);
            const updates = yield* Scope.provide(b.backend.watch!(watch("Task"))!, second);
            expect(peers[0]!.registrations).toEqual([["Task"]]);
            yield* Scope.provide(b.backend.watch!(watch("Team"))!, second);
            expect(peers).toHaveLength(1);
            expect(peers[0]!.registrations.at(-1)).toEqual(["Task", "Team"]);
            const before = requests.length;
            expect(yield* Effect.flip(open("ben"))).toMatchObject({ kind: "NotFound" });
            expect(requests).toHaveLength(before);
            yield* Scope.close(first, Exit.void);
            expect(peers[0]!.readyState).toBe(1);
            peers[0]!.refresh();
            expect((yield* Stream.runHead(updates))._tag).toBe("Some");
            yield* alice.revoke;
            expect(yield* Effect.flip(open("alice"))).toMatchObject({ kind: "NotFound" });
            expect(yield* Effect.isFailure(readObjects(b.backend, objectSubset("Task")))).toBe(true);
            expect(requests).toHaveLength(before);
            yield* Scope.close(second, Exit.void);
            yield* Effect.promise(() => peers[0]!.closed);
        })
    );
}, 15000);

test("reapproving a Connect account cannot reactivate a published adapter or a previously opened view", async () => {
    await run(
        Effect.gen(function* () {
            const { binding, enroll, requests } = yield* fixture();
            const account = yield* enroll("alice", "a");
            const alice = yield* binding.get({ user: "alice" });
            const published = yield* publish(alice, account);
            const existing = yield* alice.open(published);
            const tasks = objectSubset("Task");
            expect((yield* readObjects(existing.backend, tasks)).rows[0]?.key).toBe("hello");
            yield* account.revoke;
            const fresh = yield* account.reapprove;
            expect(fresh.source).toEqual(account.ref.source);
            expect(fresh.grant).not.toBe(account.ref.grant);
            const before = requests.length;
            expect(yield* Effect.isFailure(readObjects(existing.backend, tasks))).toBe(true);
            expect(yield* Effect.isFailure(alice.open(published))).toBe(true);
            expect(yield* Effect.isFailure(publish(alice, { connectionId: "stale", ref: account.ref }))).toBe(
                true
            );
            expect(requests).toHaveLength(before);
            const updated = yield* publish(alice, { connectionId: "current", ref: fresh });
            const view = yield* alice.open(updated);
            expect((yield* readObjects(view.backend, tasks)).rows[0]?.key).toBe("hello");
            expect(requests.length).toBeGreaterThan(before);
        })
    );
}, 15000);

test("a shared service credential keeps separate actor scopes while personal credentials stay private", async () => {
    await run(
        Effect.gen(function* () {
            const { binding, enroll, requests, opens } = yield* fixture();
            const service = yield* enroll("issuer", "service", true);
            const alice = yield* binding.get({ user: "alice" });
            const bob = yield* binding.get({ user: "bob" });
            const published = yield* publish(alice, service);
            const first = yield* alice.open(published);
            const second = yield* bob.open(published);
            expect(opens).toEqual(["alice", "bob"]);
            expect(first.replicaIdentity?.access).not.toBe(second.replicaIdentity?.access);
            const start = requests.length;
            for (const endpoint of [first, second]) {
                expect((yield* readObjects(endpoint.backend, objectSubset("Task"))).rows[0]?.key).toBe(
                    "hello"
                );
            }
            expect(requests.slice(start).map((r) => r.header)).toEqual(["Bearer service", "Bearer service"]);
            yield* service.revoke;
            const before = requests.length;
            for (const endpoint of [first, second]) {
                expect(yield* Effect.isFailure(readObjects(endpoint.backend, objectSubset("Task")))).toBe(
                    true
                );
            }
            expect(requests).toHaveLength(before);
        })
    );
}, 15000);
