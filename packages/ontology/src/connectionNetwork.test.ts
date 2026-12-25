import { it } from "@effect/vitest";
import { makeConnectManager } from "@party-stack/connect";
import { connectionNetwork } from "@party-stack/connect/server";
import { connectSchema } from "@party-stack/connect/spec";
import { BackendError } from "@party-stack/ontology-backend";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { MemoryBlobBytesStore, MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { makeTestRuntime } from "@party-stack/runtime/testing";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import {
    adapter,
    build,
    cachedProxy,
    compose,
    defineModule,
    provide,
    proxy,
    restrictedNetwork,
} from "./module.js";

const source = { objectType: "ExternalSessionConnection", property: "egress" } as const;
const instance = { id: "workspace", service: "directory", instanceUrl: "https://directory.example" };
const caller = { type: s.struct({ user: s.string() }) };
const inventory = s.ontology({
    ...connectSchema,
    id: "inventory",
    context: caller,
    objectTypes: {
        ...connectSchema.objectTypes,
        ExternalSessionConnection: s.objectType({
            primaryKey: "id",
            properties: {
                ...connectSchema.objectTypes.ExternalSessionConnection.fields,
                owner: s.string(),
                egress: s.networkReference("saved"),
            },
        }),
    },
    policy: {
        objects: {
            select: [
                sub("mine", {
                    from: { source: { objectType: source.objectType }, binding: "c" },
                    select: ["id", "egress"].map((p) => selectField(p, field("c", p))),
                    where: eq(field("c", "owner"), context("user")),
                }),
            ],
        },
    },
});
const app = s.ontology({
    id: "app",
    context: caller,
    functions: { lookup: s.functionSignature({ parameters: {}, returnType: s.string() }) },
    policy: { objects: { select: [] }, functions: [{ function: "lookup", check: literal(true) }] },
});
const rows = queryBuilder<typeof inventory.Type>()
    .from({ c: "ExternalSessionConnection" })
    .select(({ c }) => ({ id: c.id, egress: c.egress }));
const imports = { connect: inventory };
const handlers = defineModule({
    ontology: app,
    imports,
    functions: {
        lookup: async (_, { ontology, env }) => {
            const connect = await ontology.open(env.connect);
            const [account] = await connect.query(rows);
            if (!account) return "no access";
            const directory = await connect.networks.open(account.egress);
            return (await directory.fetch("/api/me")).text();
        },
    },
});
const application = defineModule({
    ontology: app,
    imports,
    functions: { lookup: { javascript: "lookup" } },
});
const direct = provide(adapter(inventory, "inventory"), {
    saved: restrictedNetwork("directory", { pathPrefix: "/api" }),
});
const through = provide(proxy(inventory), { upstream: direct });
const cache = provide(cachedProxy(inventory), { upstream: through });
const combined = provide(compose({ ontology: { ...inventory, policy: undefined }, imports: { inventory } }), {
    inventory: cache,
});

const current = {
    id: "same-id",
    title: "Directory",
    owner: "alice",
    userId: "service-account",
    status: "active",
    serviceInstance: instance.id,
    egress: { network: "saved" },
} as const;
const fixture = Effect.fnUntraced(function* (tenant: string, sent: string[]) {
    const runtime = yield* makeTestRuntime({
        owner: tenant,
        namespace: "connect",
        blobBytes: new MemoryBlobBytesStore(),
        encryptionKeyring: Effect.promise(async () => {
            const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
                "encrypt",
                "decrypt",
            ]);
            return { active: Effect.succeed({ id: "key", key }), get: () => Effect.succeed(key) };
        }),
    });
    const manager = yield* makeConnectManager({
        ir: { ...inventory, policy: undefined, context: undefined },
        services: [
            {
                connector: {
                    service: instance.service,
                    acquire: ({ credential }) =>
                        Effect.succeed({
                            createWebSocket: () => Effect.die("unexpected WebSocket"),
                            fetch: Effect.fnUntraced(function* (request: Request) {
                                expect(request.url).toBe(instance.instanceUrl + "/api/me");
                                expect(request.redirect).toBe("manual");
                                expect(request.headers.has("authorization")).toBe(false);
                                sent.push(yield* credential);
                                return new Response("profile-" + tenant);
                            }),
                        }),
                },
                instances: [instance],
            },
        ],
        startMaintenance: false,
    }).pipe(Effect.provideService(Runtime, runtime));
    const record = { ...current, sessionId: "session-" + tenant };
    yield* manager.store.put(source.objectType, record);
    return { ...manager, record };
});

for (const [name, connect] of [
    ["direct", direct],
    ["composed cached proxy", combined],
] as const)
    it.live("an imported " + name + " uses the authorized tenant's current Connect credential", () =>
        Effect.gen(function* () {
            const sent: string[] = [];
            const a = yield* fixture("a", sent);
            const b = yield* fixture("b", sent);
            const resolve = ({ deployment }: { deployment: string }) =>
                deployment === "a"
                    ? Effect.succeed(a)
                    : deployment === "b"
                      ? Effect.succeed(b)
                      : Effect.fail(
                            new BackendError({
                                operation: "scope",
                                kind: "NotFound",
                                message: "Unavailable",
                                retryable: false,
                            })
                        );
            const host = yield* makeHost({
                adapters: {
                    inventory: {
                        version: "1",
                        open: ({ deployment }) =>
                            Effect.map(resolve({ deployment: deployment.name }), (m) => m.backend),
                    },
                },
                networks: { directory: connectionNetwork({ version: "1", source, instance, resolve }) },
                functions: { loadJavaScript: () => Effect.succeed(handlers.functions) },
            });
            const graph = build(provide(application, { connect }));
            for (const name of ["a", "b"]) yield* host.deploy(name, graph);
            expect(sent).toEqual([]);
            expect(JSON.stringify(graph)).not.toContain("session-a");
            const read = Effect.fnUntraced(function* (name: string, user: string) {
                const bound = yield* host.bind(name, app);
                const view = yield* bound.get({ user });
                return yield* view.backend.executeFunction("lookup", {});
            });
            expect(yield* read("a", "guest")).toBe("no access");
            expect(yield* read("a", "alice")).toBe("profile-a");
            expect(yield* read("b", "alice")).toBe("profile-b");
            yield* a.store.put(source.objectType, { ...a.record, sessionId: "rotated" });
            expect(yield* read("a", "alice")).toBe("profile-a");
            yield* a.store.put("ServiceInstance", {
                ...instance,
                title: "Changed",
                instanceUrl: "https://other.example",
            });
            expect(yield* Effect.isFailure(read("a", "alice"))).toBe(true);
            yield* a.store.put("ServiceInstance", { ...instance, title: "Directory" });
            yield* a.store.put(source.objectType, { ...a.record, status: "inactive" });
            expect(yield* Effect.isFailure(read("a", "alice"))).toBe(true);
            const transferred = { ...a.record, owner: "guest" };
            yield* a.store.put(source.objectType, transferred);
            expect(yield* read("a", "alice")).toBe("no access");
            expect(sent).toEqual(["session-a", "session-b", "rotated"]);
            expect(yield* read("a", "guest")).toBe("profile-a");
            expect(sent).toEqual(["session-a", "session-b", "rotated", "session-a"]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
