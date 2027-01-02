import { it } from "@effect/vitest";
import { objectExecutor, queryData, readObjects, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressAuthority } from "@party-stack/ontology-spec";
import {
    adapter,
    getObject,
    cachedProxy,
    implementOntology,
    provide,
    proxy,
    replica,
    schema as s,
    type EgressReference,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import {
    updateObject,
    deriveEgress,
    createOntology,
    lookup,
    deleteObject,
} from "@party-stack/ontology-spec/program";
import { field, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph, decodeGraph, module } from "@party-stack/ontology-storage/module";
import { Platform, MemoryRuntime } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { expect } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";
import { adapterProvider, makeDeployments } from "./index.js";

const remote = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: {
        Person: s.objectType({ primaryKey: "id", properties: { id: s.string(), name: s.string() } }),
    },
});
const resources = provide(
    module({
        build: () => ({
            data: adapter(remote, {
                imports: { api: s.egressReference(), version: s.string() },
                run: "people",
            }),
        }),
    })
);
const account = { id: s.string(), access: s.egressReference("directoryApi") };
const catalog = s.ontology({
    id: "catalog",
    user: s.string(),
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: account }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference(remote) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        connect: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Account", { id, access: deriveEgress("directoryApi") })],
        }),
        remove: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        attach: s.actionType({
            parameters: { id: s.string(), account: objectReference("Account"), version: s.string() },
            program: ({ id, account, version }) => [
                createObject("Source", {
                    id,
                    data: createOntology(resources.data, { api: lookup(account).access, version }),
                }),
            ],
        }),
    }),
});
const origin = "https://directory.example";
const graph = (mode: string, dynamic = false, pathPrefix = "/people") => {
    const source = dynamic
        ? adapter("directory", { imports: resources.data.parameters, run: "people" })
        : resources.data;

    const target =
        mode === "direct"
            ? source
            : provide(
                  (mode === "proxy" ? proxy : mode === "replica" ? replica : cachedProxy)(source.ontology),
                  {
                      upstream: source,
                  }
              );
    return decodeGraph(
        encodeGraph(
            build(
                provide(implementOntology(catalog), {
                    directory: target,
                    directoryApi: egressAuthority(origin, { methods: ["GET"], pathPrefix }),
                })
            )
        )
    );
};
const connect = {
    name: "connect",
    id: "enroll",
    parameters: { id: "private-account" },
};
const attach = {
    name: "attach",
    id: "attach",
    parameters: { account: "private-account", id: "public", version: "v42" },
};
const selection = {
    select: [
        sub("rows", {
            from: { source: { objectType: "Source" }, binding: "s" },
            select: [selectField("data", field("s", "data"))],
        }),
    ],
};
const installer = session("admin");
for (const dynamic of [false, true])
    for (const mode of ["direct", "proxy", "cachedProxy", "replica"])
        it.live(
            "an instance keeps its inputs and current grant across callers, scopes and revocation (" +
                mode +
                ", " +
                (dynamic ? "dynamic" : "fixed") +
                ")",
            () =>
                Effect.gen(function* () {
                    const accesses: string[] = [];
                    const opens: string[] = [];
                    const requests: string[] = [];
                    const host = yield* authenticatedHost({
                        providers: [
                            adapterProvider("people", {
                                version: "1",
                                open: ({ env, partition, definition: ontology, principal, egress }) =>
                                    Effect.gen(function* () {
                                        opens.push(String(principal.user));
                                        expect(Object.keys(env).sort()).toEqual(["api", "version"]);
                                        expect(env.version).toBe("v42");
                                        expect(env.api).toEqual({ egress: "api" });
                                        const client = yield* egress.open(env.api as EgressReference);
                                        expect(yield* Effect.isFailure(client.fetch("/private"))).toBe(true);
                                        expect(
                                            yield* Effect.isFailure(
                                                client.fetch("/people", { method: "POST" })
                                            )
                                        ).toBe(true);
                                        const backend = makeOntologyBackend({
                                            ir: dynamic ? remote : ontology,
                                            name: "directory",
                                            sourceId: partition.namespace,
                                            action: () => undefined,
                                            executeFunction: () => Effect.die("Unexpected function"),
                                            execute: objectExecutor(() =>
                                                Effect.gen(function* () {
                                                    accesses.push(String(principal.user));
                                                    const response = yield* client.fetch(
                                                        "/people/" + String(env.version)
                                                    );
                                                    expect(response.status).toBe(200);
                                                    return {
                                                        rows: [
                                                            {
                                                                key: "1",
                                                                value: { id: "1", name: principal.user },
                                                            },
                                                        ],
                                                        complete: true,
                                                    };
                                                })
                                            ),
                                        });
                                        return dynamic
                                            ? { definition: { kind: "static" as const, ir: remote }, backend }
                                            : backend;
                                    }),
                            }),
                        ],
                    }).pipe(
                        Effect.provideService(Platform, {
                            ...(yield* Platform),
                            egress: {
                                allow: [egressAuthority(origin)],
                                version: "1",
                                fetch: (req) =>
                                    Effect.sync(() => {
                                        requests.push(req.url);
                                        return new Response("ok");
                                    }),
                            },
                        })
                    );
                    yield* host.deploy("directory", graph(mode, dynamic), installer);
                    const parent = yield* host.bind("directory", catalog);
                    const alice = yield* parent.get({ user: "alice" });
                    yield* alice.backend.applyAction(connect);
                    yield* alice.backend.applyAction(attach);
                    yield* alice.backend.applyAction(attach);
                    expect(opens).toEqual([]);
                    const sources = yield* queryData(alice.backend, selection);
                    expect(sources.rows).toHaveLength(1);
                    expect(JSON.stringify(sources)).not.toMatch(/private-account|directoryApi|v42/);
                    const ref = (sources.rows as { data: OntologyReference }[])[0]!.data;
                    expect(yield* Effect.isFailure(alice.open({ ...ref, id: "forged" }))).toBe(true);
                    const first = yield* Scope.make();
                    const one = yield* Scope.provide(alice.open(ref), first);
                    expect(one.ir.objectTypes.map((t) => t.name)).toEqual(["Person"]);
                    expect(one.context.user).toBe("alice");
                    const people = objectSubset("Person");
                    expect((yield* readObjects(one.backend, people)).rows[0]?.value.name).toBe("alice");
                    const two = yield* alice.open(ref);
                    yield* Scope.close(first, Exit.void);
                    expect(yield* Effect.isFailure(readObjects(one.backend, people))).toBe(true);
                    expect((yield* readObjects(two.backend, people)).rows[0]?.value.name).toBe("alice");
                    const other = yield* (yield* parent.get({ user: "bob" })).open(ref);
                    expect((yield* readObjects(other.backend, people)).rows[0]?.value.name).toBe("bob");
                    expect(opens).toEqual(["alice", "bob"]);
                    expect(accesses).toContain("alice");
                    expect(accesses).toContain("bob");
                    expect(new Set(requests)).toEqual(new Set([origin + "/people/v42"]));
                    yield* alice.backend.applyAction({
                        name: "remove",
                        id: "revoke",
                        parameters: { account: "private-account" },
                    });
                    const count = requests.length;
                    for (const view of [two, other])
                        expect(yield* Effect.isFailure(readObjects(view.backend, people))).toBe(true);
                    expect(yield* Effect.isFailure(alice.open(ref))).toBe(true);
                    // A later enrollment at the same key must never donate credentials
                    // to old adapters, including those wrapped in a replica or proxy.
                    yield* alice.backend.applyAction({ ...connect, id: "reenroll" });
                    expect(yield* Effect.isFailure(alice.open(ref))).toBe(true);
                    for (const view of [two, other])
                        expect(yield* Effect.isFailure(readObjects(view.backend, people))).toBe(true);
                    expect(requests.length).toBe(count);
                }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
        );

it.live("a replacement destination blocks a captured input before a cache can answer", () =>
    Effect.gen(function* () {
        let opens = 0;
        const host = yield* authenticatedHost({
            providers: [
                adapterProvider("people", {
                    version: "1",
                    open: ({ definition: ontology }) =>
                        Effect.sync(() => {
                            opens++;
                            return makeOntologyBackend({
                                ir: ontology,
                                name: "directory",
                                sourceId: "cache",
                                networks: [],
                                action: () => undefined,
                                executeFunction: () => Effect.die("unexpected"),
                                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                            });
                        }),
                }),
            ],
        });
        const open = Effect.fnUntraced(function* () {
            const root = yield* host.bind("directory", catalog);
            return yield* root.get({ user: "alice" });
        });
        yield* host.deploy("directory", graph("direct"), installer);
        const original = yield* open();
        yield* original.backend.applyAction(connect);
        yield* original.backend.applyAction(attach);
        const { rows } = yield* queryData(original.backend, selection);
        const [{ data }] = rows as [{ data: OntologyReference }];
        yield* original.open(data);
        expect(opens).toBe(1);
        yield* host.deploy("directory", graph("direct", false, "/people/lookup"), installer);
        const updated = yield* open();
        expect(yield* Effect.isFailure(updated.open(data))).toBe(true);
        expect(opens).toBe(1);
    }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer(MemoryRuntime.layer, { egress: { allow: [egressAuthority(origin)] } }))
    )
);

it("rejects unbound instance inputs at a fixed root", () => {
    expect(() => build(resources.data)).toThrow(/ontology reference/);
});
it.live("a fresh host reopens the original inputs from storage, without retaining any caller", () =>
    Effect.gen(function* () {
        const platform = yield* Platform;
        const disk = yield* Effect.scope;
        const deployments = makeDeployments(
            (yield* platform.acquire({ owner: "test", namespace: "deployments" })).tables
        );
        const retained = Platform.of({
            acquire: (key) => Scope.provide(platform.acquire(key), disk),
            egress: {
                allow: [egressAuthority(origin)],
                version: "1",
                fetch: () => Effect.succeed(new Response("ok")),
            },
        });
        const start = Effect.gen(function* () {
            const host = yield* authenticatedHost({
                deployments,
                providers: [
                    adapterProvider("people", {
                        version: "1",
                        open: Effect.fnUntraced(function* ({ env, definition: ontology, egress }) {
                            const api = yield* egress.open(env.api as EgressReference);
                            expect((yield* api.fetch("/people")).status).toBe(200);
                            expect(env.version).toBe("v42");
                            return makeOntologyBackend({
                                ir: ontology,
                                name: "directory",
                                sourceId: "test",
                                action: () => undefined,
                                executeFunction: () => Effect.die("unexpected"),
                                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                            });
                        }),
                    }),
                ],
            });
            return host;
        }).pipe(Effect.provideService(Platform, retained));
        const get = (host: Effect.Success<typeof start>) =>
            host.bind("directory", catalog).pipe(Effect.flatMap((root) => root.get({ user: "alice" })));
        const saved = yield* Effect.scoped(
            Effect.gen(function* () {
                const host = yield* start;
                yield* host.deploy("directory", graph("direct"), installer);
                const alice = yield* get(host);
                yield* alice.backend.applyAction(connect);
                yield* alice.backend.applyAction(attach);
                return (yield* queryData(alice.backend, selection)).rows;
            })
        );
        const alice = yield* get(yield* start);
        yield* alice.backend.applyAction(attach);
        const { rows } = yield* queryData(alice.backend, selection);
        expect(rows).toEqual(saved);
        const ref = (rows as { data: OntologyReference }[])[0]!.data;
        expect((yield* alice.open(ref)).ir.id).toBe("directory");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.live("a property-bound adapter rechecks its original grant even on cache hits", () =>
    Effect.gen(function* () {
        const root = s.ontology({
            id: "root",
            user: s.string(),
            objectTypes: {
                Account: s.objectType({ primaryKey: "id", properties: { ...account, label: s.string() } }),
                Source: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), data: s.ontologyReference(remote) },
                }),
            },
            actionTypes: ({ createObject, objectReference }) => ({
                connect: s.actionType({
                    parameters: { id: s.string(), label: s.string() },
                    program: ({ id, label }) => [
                        createObject("Account", { id, label, access: deriveEgress("directoryApi") }),
                    ],
                }),
                link: s.actionType({
                    parameters: {},
                    program: () => [createObject("Source", { id: "s", data: createOntology(remote) })],
                }),
                rename: s.actionType({
                    parameters: { id: objectReference("Account"), label: s.string() },
                    program: ({ id, label }) => [updateObject(id, { label })],
                }),
                remove: s.actionType({
                    parameters: { id: objectReference("Account") },
                    program: ({ id }) => [deleteObject(id)],
                }),
            }),
        });
        const authority = egressAuthority(origin);
        const assembly = provide(implementOntology(root), ({ self }) => ({
            directoryApi: authority,
            directory: provide(
                adapter(remote, {
                    imports: {
                        api: s.egressReference(),
                        title: s.string(),
                        flags: s.list(s.string()),
                        config: s.struct({ origin: s.string(), provider: s.string() }),
                    },
                    run: "lookup",
                }),
                {
                    flags: ["fast", "safe"],
                    config: { origin: "local", provider: "public" },
                    title: getObject(self, "Account", "shared").label,
                    api: getObject(self, "Account", "shared").access,
                }
            ),
        }));
        let reads = 0;
        const host = yield* authenticatedHost({
            providers: [
                adapterProvider("lookup", {
                    version: "1",
                    open: ({ definition, egress, env }) =>
                        Effect.gen(function* () {
                            yield* egress.open(env.api as EgressReference);
                            expect(env.flags).toEqual(["fast", "safe"]);
                            expect(env.config).toEqual({ origin: "local", provider: "public" });
                            return makeOntologyBackend({
                                ir: definition,
                                name: "lookup",
                                sourceId: "memory",
                                action: () => undefined,
                                executeFunction: () => Effect.die("unexpected"),
                                execute: objectExecutor(() =>
                                    Effect.sync(() => {
                                        reads++;
                                        return {
                                            complete: true,
                                            rows: [{ key: "x", value: { id: "x", name: env.title } }],
                                        };
                                    })
                                ),
                            });
                        }),
                }),
            ],
        }).pipe(Effect.updateService(Platform, (p) => ({ ...p, egress: { allow: [authority] } })));
        yield* host.deploy("test", decodeGraph(encodeGraph(build(assembly))), installer);
        const view = yield* (yield* host.bind("test", root)).get({ user: "alice" });
        const grant = { id: "g", name: "connect", parameters: { id: "shared", label: "directory" } };
        yield* view.backend.applyAction(grant);
        yield* view.backend.applyAction({ id: "l", name: "link", parameters: {} });
        const ref = ((yield* queryData(view.backend, selection)).rows as { data: OntologyReference }[])[0]!
            .data;
        const cached = yield* view.open(ref);
        const load = readObjects(cached.backend, objectSubset("Person"));
        expect((yield* load).rows[0]?.value.name).toBe("directory");
        yield* view.backend.applyAction({
            id: "rename",
            name: "rename",
            parameters: { id: "shared", label: "contacts" },
        });
        expect(yield* Effect.isFailure(load)).toBe(true);
        const next = readObjects((yield* view.open(ref)).backend, objectSubset("Person"));
        expect((yield* next).rows[0]?.value.name).toBe("contacts");
        expect(reads).toBe(2);
        yield* view.backend.applyAction({ id: "r", name: "remove", parameters: { id: "shared" } });
        expect(yield* Effect.isFailure(next)).toBe(true);
        yield* view.backend.applyAction({
            ...grant,
            id: "new",
            parameters: { id: "shared", label: "contacts" },
        });
        expect(yield* Effect.isFailure(next)).toBe(true);
        expect(reads).toBe(2);
        expect(
            (yield* readObjects((yield* view.open(ref)).backend, objectSubset("Person"))).rows[0]?.key
        ).toBe("x");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
