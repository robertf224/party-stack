import { type BackendQuery, readObjects, BackendError } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { makeOntologyHttpClient } from "@party-stack/ontology-server/rpc/http";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeDurableObjectRuntime, type DurableObjectRuntimeStorage } from "../src/index.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
    actionTypes: [{ name: "increment", displayName: "Increment", parameters: [] }],
};

/** Actual DO SQL and the normal HTTP protocol; no speculative server or accepted-write outbox. */
export const runProxyScenario = Effect.fnUntraced(function* (
    storage: DurableObjectRuntimeStorage,
    kind: "proxy" | "cached-proxy"
) {
    const runtime = yield* makeDurableObjectRuntime({ storage, owner: "proxy-test", namespace: "cache" });
    let executions = 0,
        loads = 0,
        forwards = 0;
    let loseReply = true;
    const upstream = yield* makeOwnedBackend({
        namespace: "upstream",
        ir,
        mutators: {
            increment: (tx) =>
                Effect.gen(function* () {
                    const previous = yield* tx.get("Item", "one");
                    yield* tx.put("Item", { id: "one", count: Number(previous?.count ?? 0) + 1 });
                    executions++;
                }),
        },
    }).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start;
    yield* upstream.storage.transaction((tx) => tx.put("Item", { id: "one", count: 0 }));
    const execute: BackendQuery = (doc, settings) =>
        Effect.suspend(() => {
            if (settings?.coverage) loads++;
            return upstream.execute(doc, settings);
        });
    const backend = {
        ...upstream,
        // A cache must invalidate after its own writes even without source notifications.
        changes: undefined,
        refresh: () => ({ pollIntervalMs: false as const }),
        execute,
        applyAction: Effect.fnUntraced(function* (request: Parameters<typeof upstream.applyAction>[0]) {
            forwards++;
            const receipt = yield* upstream.applyAction(request);
            if (loseReply) {
                loseReply = false;
                return yield* new BackendError({
                    operation: "applyAction",
                    kind: "Unavailable",
                    retryable: false,
                    actionOutcome: "unknown",
                    message: "The upstream reply was lost.",
                });
            }
            return receipt;
        }),
    };
    const open = Effect.fnUntraced(function* () {
        const cache =
            kind === "cached-proxy"
                ? yield* makeReplica({
                      definition: { kind: "static", ir },
                      backend,
                      live: false,
                      cache: { objects: false },
                      demand: { idleRetentionMs: 60_000 },
                  }).pipe(Effect.provideService(Runtime, runtime))
                : undefined;
        const server = yield* makeOntologyServer({
            enableRealtime: true,
            ...(cache ? { kind: "cached-proxy" as const, cache } : { kind: "proxy" as const }),
            backend,
            ir,
            dangerouslyAllowInternalAccess: true,
            authenticate: (request) =>
                request.headers.get("authorization") === "Bearer test"
                    ? Effect.succeed({})
                    : Effect.fail(
                          new BackendError({
                              operation: "authentication",
                              kind: "Unauthenticated",
                              retryable: false,
                              message: "Denied",
                          })
                      ),
        });
        const handleRequest = yield* makeOntologyHttpHandler(server);
        const connect = (token: string) =>
            makeOntologyHttpClient({ url: "https://proxy.test/rpc" }).pipe(
                Effect.flatMap((client) => client.ontology()),
                Effect.provide(FetchHttpClient.layer),
                Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
                    const request = new Request(input, init);
                    request.headers.set("authorization", `Bearer ${token}`);
                    return handleRequest(request);
                })
            );
        return { cache, connect };
    });
    const first = yield* Effect.scoped(
        Effect.gen(function* () {
            const { cache, connect } = yield* open();
            const denied = yield* Effect.result(connect("wrong"));
            const client = yield* connect("test");
            const subset = objectSubset("Item");
            yield* readObjects(client.backend, subset);
            yield* readObjects(client.backend, subset);
            const initialLoads = loads;
            const request = { id: "increment-1", name: "increment", parameters: {} };
            const lost = yield* Effect.result(client.backend.applyAction(request));
            const forwardsBeforeRetry = forwards;
            const receipt = yield* client.backend.applyAction(request);
            const repeated = yield* client.backend.applyAction(request);
            const snapshot = yield* readObjects(client.backend, subset);
            return {
                denied: denied._tag === "Failure" && denied.failure.kind === "Unauthenticated",
                committed: !client.backend.speculative,
                initialLoads,
                lostReplyUnknown: lost._tag === "Failure" && lost.failure.actionOutcome === "unknown",
                forwardsBeforeRetry,
                count: snapshot.rows[0]?.value.count,
                sameReceipt: receipt.operationId === repeated.operationId,
                pending: cache ? (yield* cache.outbox.entries).length : 0,
            };
        })
    );
    // Reconstruct the proxy/cache over the same durable tables, with all previous leases closed.
    const reopened = yield* Effect.scoped(
        Effect.gen(function* () {
            const { cache, connect } = yield* open();
            const collected = cache
                ? yield* cache.collectGarbage({ minUnusedAgeMs: 0, maxCandidates: 10 })
                : 0;
            const client = yield* connect("test");
            const snapshot = yield* readObjects(client.backend, objectSubset("Item"));
            return {
                count: snapshot.rows[0]?.value.count,
                pending: cache ? (yield* cache.outbox.entries).length : 0,
                collected,
            };
        })
    );
    return { ...first, executions, reopened };
});
