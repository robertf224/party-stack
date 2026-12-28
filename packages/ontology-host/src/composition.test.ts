import { it } from "@effect/vitest";
import { makeOntologyBackend, type OntologyBackendService } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import {
    adapter,
    alias,
    compose,
    implementation as makeImplementation,
    provide,
    cachedProxy,
    schema as s,
    owned,
    projected,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { eq, literal, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { build, decodeGraph, encodeGraph, module } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { providerEnvironment } from "./projection.js";
import { type BoundOntology, bindingReader, makeHost, type BackendAdapter } from "./index.js";

const context = { type: s.struct({ tenant: s.string() }) };
const caller = { tenant: "one", user: "alice" };
const memory = Platform.layer(MemoryRuntime.layer);
const parameters = { id: s.string(), points: s.integer() };
const scores = s.ontology({
    id: "scores",
    objectTypes: { Score: s.objectType({ primaryKey: "id", properties: parameters }) },
    actionTypes: ({ createObject }) => ({
        score: s.actionType({
            parameters,
            program: ({ id, points }) => [createObject("Score", { id, points })],
        }),
    }),
});
const storage = makeImplementation({ ontology: scores });

const events = provide(cachedProxy(scores), { upstream: storage });
const round = s.ontology({
    id: "match",
    actionTypes: { record: s.actionType({ parameters }) },
    functions: { standings: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
});
const game = adapter(
    makeImplementation({
        ontology: round,
        version: "1.2.0",
        imports: { events: scores, board: scores },
    }),
    "match"
);
const lobby = s.ontology({
    id: "lobby",
    user: s.string(),
    context,
    objectTypes: {
        Match: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), play: s.ontologyReference(round) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        start: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Match", { id, play: createOntology(round) })],
        }),
    }),
    functions: { totals: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
});
const home = makeImplementation({
    ontology: lobby,
    imports: { board: scores, match: { ontology: round, range: "^1.0.0" } },
    functions: { totals: { external: "totals", version: "1" } },
});
const application = provide(home, () => {
    const board = owned(storage);
    return { match: provide(game, { events, board }), board };
});
const scoreRows = objectSubset("Score");
const points = (backend: OntologyBackendService) =>
    backend
        .query(scoreRows)
        .pipe(Effect.map((r) => r.rows.map((row) => row.value.points).sort((a, b) => Number(a) - Number(b))));

const games: BackendAdapter = {
    version: "1",
    open: ({ ontology, partition, reference }) =>
        Effect.succeed(
            makeOntologyBackend({
                ir: ontology,
                name: "game",
                sourceId: partition.namespace,
                networks: [],
                supportsIdempotency: true,
                scan: () => Effect.succeed({ rows: [], complete: true }),
                applyAction: (invocation) =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const { env, open } = yield* providerEnvironment(game);
                            const local = yield* open(env.events);
                            const global = yield* open(env.board);
                            // Separate idempotent submissions. Retry the same pair after any partial success.
                            const receipt = yield* local.backend.applyAction({
                                ...invocation,
                                name: "score",
                            });
                            const id = JSON.stringify([reference!.id, invocation.id]);
                            yield* global.backend.applyAction({
                                id,
                                name: "score",
                                parameters: { ...invocation.parameters, id },
                            });
                            return receipt;
                        })
                    ),
                executeFunction: () =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const { env, open } = yield* providerEnvironment(game);
                            return {
                                here: yield* points((yield* open(env.events)).backend),
                                all: yield* points((yield* open(env.board)).backend),
                            };
                        })
                    ),
            })
        ),
};
const matchRef = Effect.fnUntraced(function* (view: BoundOntology, id: string) {
    const { rows } = yield* view.backend.query({
        select: [
            sub("rows", {
                from: { source: { objectType: "Match" }, binding: "m" },
                select: ["id", "play"].map((key) => selectField(key, field("m", key))),
            }),
        ],
    });
    const ref = (rows as { id: string; play: OntologyReference }[]).find((row) => row.id === id)?.play;
    return ref;
});
const openMatch = Effect.fnUntraced(function* (view: BoundOntology, id: string) {
    const ref = yield* matchRef(view, id);
    // Even a guessed ID and syntactically valid source must have a backing row.
    return yield* view.open(
        ref ?? { ontology: "match", id, source: { objectType: "Match", primaryKey: id, property: "play" } }
    );
});

it.live(
    "one lobby has private per-match replicas and a shared leaderboard within each tenant",
    () =>
        Effect.gen(function* () {
            const ids: string[] = [];
            let source: OntologyReference | undefined;
            let escaped: Effect.Effect<boolean> | undefined;
            const totals = () =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const { context, env, open, parentObject } = yield* providerEnvironment(home);
                        expect(parentObject).toBeNull();
                        expect(context.tenant).toBe(caller.tenant);
                        // @ts-expect-error A version constraint does not create a private access path.
                        expect(env.match).toBeUndefined();
                        expect(JSON.parse(JSON.stringify(context))).toEqual(caller);
                        ids.push(env.board.id);
                        const global = yield* open(env.board);
                        const round = yield* open(source!);
                        expect(yield* round.backend.executeFunction("standings", {})).toEqual({
                            here: [4],
                            all: [4, 8],
                        });
                        const handler = yield* providerEnvironment({ ontology: lobby });
                        expect(yield* Effect.isFailure(handler.open({ ...source!, id: "forged" }))).toBe(
                            true
                        );
                        expect((yield* handler.open(source!)).backend.sourceId).toBe(round.backend.sourceId);
                        const saved = open(env.board);
                        escaped = Effect.scoped(Effect.isFailure(saved));
                        return yield* points(global.backend);
                    })
                );
            const host = yield* makeHost({
                adapters: {
                    match: {
                        ...games,
                        open: (input) =>
                            Effect.gen(function* () {
                                const { env } = yield* providerEnvironment(game);
                                ids.push(env.board.id);
                                return yield* games.open(input);
                            }),
                    },
                },
                externalFunctions: { totals: { version: "1", run: totals } },
            });
            yield* host.deploy("play", build(application));
            const binding = yield* host.bind("play", lobby);
            const view = yield* binding.get(caller);
            const { backend } = view;
            for (const id of ["a", "b"])
                yield* backend.applyAction({ name: "start", id, parameters: { id } });
            const a = yield* openMatch(view, "a");
            const b = yield* openMatch(view, "b");
            const play = (match: BoundOntology, points: number) =>
                match.backend.applyAction({
                    name: "record",
                    id: "turn-1",
                    parameters: { id: "player", points },
                });
            yield* play(a, 4);
            yield* play(b, 8);
            yield* play(a, 4);
            source = yield* matchRef(view, "a");
            expect(source?.source?.primaryKey).toBe("a");
            expect(yield* backend.executeFunction("totals", {})).toEqual([4, 8]);
            expect(yield* escaped!).toBe(true);
            expect(ids.length).toBeGreaterThan(2);
            expect(new Set(ids).size).toBe(1);
            expect(yield* a.backend.executeFunction("standings", {})).toEqual({ here: [4], all: [4, 8] });
            const peer = yield* binding.get({ ...caller, user: "blair" });
            expect(yield* (yield* openMatch(peer, "b")).backend.executeFunction("standings", {})).toEqual({
                here: [8],
                all: [4, 8],
            });
            expect(yield* Effect.isFailure(openMatch(view, "blocked"))).toBe(true);
            yield* host.deploy("play-two", build(application));
            const other = yield* (yield* host.bind("play-two", lobby)).get({ ...caller, tenant: "two" });
            expect(yield* Effect.isFailure(openMatch(other, "a"))).toBe(true);
            yield* other.backend.applyAction({ name: "start", id: "a", parameters: { id: "a" } });
            expect(yield* (yield* openMatch(other, "a")).backend.executeFunction("standings", {})).toEqual({
                here: [],
                all: [],
            });
            expect(new Set(ids).size).toBe(2);
            expect(yield* Effect.isFailure(backend.query(scoreRows))).toBe(true);
            expect(yield* Effect.isFailure(host.bind("play", scores))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("10 seconds")),
    15000
);

it.live(
    "each match can cache its enclosing board without creating a board per match",
    () =>
        Effect.gen(function* () {
            const board = owned(storage);
            const graph = build(
                provide(home, () => ({
                    board,
                    match: provide(game, {
                        events,
                        board: provide(cachedProxy(scores), { upstream: board }),
                    }),
                }))
            );
            const totals = () =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const { env, open } = yield* providerEnvironment(home);
                        return yield* points((yield* open(env.board)).backend);
                    })
                );
            const host = yield* makeHost({
                adapters: { match: games },
                externalFunctions: { totals: { version: "1", run: totals } },
            });
            yield* host.deploy("league", graph);
            const binding = yield* host.bind("league", lobby);
            for (const id of ["a", "b"]) {
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const view = yield* binding.get(caller);
                        yield* view.backend.applyAction({ name: "start", id, parameters: { id } });
                        const match = yield* openMatch(view, id);
                        yield* match.backend.applyAction({
                            name: "record",
                            id: "turn",
                            parameters: { id: "player", points: id === "a" ? 4 : 8 },
                        });
                    })
                );
            }
            const view = yield* binding.get(caller);
            expect(yield* view.backend.executeFunction("totals", {})).toEqual([4, 8]);
            const match = yield* openMatch(view, "b");
            expect(yield* match.backend.executeFunction("standings", {})).toEqual({ here: [8], all: [4, 8] });
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("10 seconds")),
    15000
);

it.live(
    "a native module function can correlate independent authorized imports through the shared planner",
    () =>
        Effect.gen(function* () {
            const directory = s.ontology({
                id: "directory",
                user: s.string(),
                context: {
                    ...context,
                    type: s.struct({ tenant: s.string(), east: s.string() }),
                },
                functions: { compare: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
            });
            const module = makeImplementation({
                ontology: directory,
                imports: { east: scores, west: scores },
                functions: { compare: { external: "compare", version: "1" } },
            });
            const site = adapter(scores, "scores");
            const graph = build(provide(module, { east: site, west: site }));
            const siteProvider = (points: number): BackendAdapter => ({
                version: "1",
                open: () =>
                    Effect.succeed(
                        makeOntologyBackend({
                            ir: scores,
                            name: "scores",
                            sourceId: "site-" + points,
                            supportsIdempotency: false,
                            scan: (subset) =>
                                compileObjectSubset(scores, subset).pipe(
                                    Effect.map(({ query }) => ({
                                        rows: evaluateQuery(
                                            [{ key: "same", value: { id: "same", points } }],
                                            query ?? {}
                                        ),
                                        complete: true,
                                    }))
                                ),
                            applyAction: () => Effect.die("Unexpected action"),
                            executeFunction: () => Effect.die("Unexpected function"),
                        })
                    ),
            });
            const query = {
                select: [
                    sub("scores", {
                        from: { source: { objectType: "Score" }, binding: "e" },
                        select: [
                            selectField("points", field("e", "points")),
                            sub("other", {
                                from: { source: { ontology: "west", objectType: "Score" }, binding: "w" },
                                where: eq(field("w", "id"), field("e", "id")),
                                select: [selectField("points", field("w", "points"))],
                            }),
                        ],
                    }),
                ],
            };
            const host = yield* makeHost({
                adapters: {
                    scores: {
                        version: "1",
                        open: (request) =>
                            siteProvider(
                                request.node === graph.nodes[graph.root]!.imports.east!.target ? 12 : 40
                            ).open(request),
                    },
                },
                externalFunctions: {
                    compare: {
                        version: "1",
                        run: () =>
                            Effect.scoped(
                                Effect.gen(function* () {
                                    const subset = yield* providerEnvironment({
                                        imports: { east: scores },
                                    });
                                    expect(subset.context).toEqual({ ...caller, east: "region" });
                                    expect(Object.keys(subset.env)).toEqual(["east"]);
                                    expect(subset.env.east.ontology).toBe("scores");
                                    expect(
                                        yield* Effect.isFailure(
                                            providerEnvironment({ imports: { west: lobby } })
                                        )
                                    ).toBe(true);
                                    const { env, open } = yield* providerEnvironment(module);
                                    const east = yield* open(env.east);
                                    const west = yield* open(env.west);
                                    const options = {
                                        reader: bindingReader(east),
                                        sources: { west: bindingReader(west) },
                                    };
                                    const planned = yield* executeQuery(query, options);
                                    const reference = yield* executeQuery(query, {
                                        ...options,
                                        strategy: "reference",
                                    });
                                    expect(planned.value).toEqual(reference.value);
                                    return planned.value;
                                })
                            ),
                    },
                },
            });
            yield* host.deploy("compare", graph);
            const binding = yield* host.bind("compare", directory);
            const { backend } = yield* binding.get({ ...caller, east: "region" });
            expect(yield* backend.executeFunction("compare", {})).toEqual({
                scores: [{ points: 12, other: [{ points: 40 }] }],
            });
            expect(yield* Effect.isFailure(backend.query(query))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory))
);

it.live("children import their own enclosing instance, its projections and a workspace-local sibling", () =>
    Effect.gen(function* () {
        const app = s.ontology({
            id: "app",
            functions: { read: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
        });
        const fields = { id: s.string(), title: s.string(), secret: s.string() };
        const workspace = s.ontology({
            id: "workspace",
            objectTypes: {
                Doc: s.objectType({
                    primaryKey: "id",
                    properties: { ...fields, app: s.ontologyReference(app) },
                }),
            },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: fields,
                    program: (values) => [createObject("Doc", { ...values, app: createOntology(app) })],
                }),
            }),
        });
        const catalog = s.ontology({
            id: "catalog",
            objectTypes: {
                Tenant: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), workspace: s.ontologyReference(workspace) },
                }),
            },
            actionTypes: ({ createObject }) => ({
                enroll: s.actionType({
                    parameters: { id: s.string() },
                    program: ({ id }) => [
                        createObject("Tenant", { id, workspace: createOntology(workspace) }),
                    ],
                }),
            }),
        });
        const selection = { objectTypes: { Doc: ["id", "title"] } } as const;
        const client = makeImplementation({
            ontology: app,
            imports: { full: workspace, titles: projected(workspace, selection), board: scores },
            functions: { read: { external: "read", version: "1" } },
        });
        const service = provide(
            makeImplementation({ ontology: workspace, imports: { board: scores } }),
            ({ self }) => {
                const board = owned(storage);
                return {
                    board,
                    app: provide(client, { full: self, titles: projected(self, selection), board }),
                };
            }
        );
        const assembly = build(provide(makeImplementation({ ontology: catalog }), { workspace: service }));
        const read = () =>
            Effect.scoped(
                Effect.gen(function* () {
                    const { env, open, parentObject } = yield* providerEnvironment(client);
                    const full = yield* open(env.full);
                    const titles = yield* open(env.titles);
                    const board = yield* open(env.board);
                    const docs = objectSubset("Doc");
                    const rows = (yield* titles.backend.query(docs)).rows.map((r) => r.value);
                    expect(titles.ir.actionTypes).toEqual([]);
                    expect(
                        yield* Effect.isFailure(
                            titles.backend.applyAction({ name: "add", id: "private", parameters: {} })
                        )
                    ).toBe(true);
                    return {
                        parentObject,
                        rows,
                        count: (yield* full.backend.query(docs)).rows.length,
                        board: env.board.id,
                        source: board.backend.sourceId,
                    };
                })
            );
        const host = yield* makeHost({
            externalFunctions: { read: { version: "1", run: read } },
        });
        yield* host.deploy("docs", assembly);
        const directory = yield* (yield* host.bind("docs", catalog)).get({ user: "a" });
        const ids = new Set();
        for (const tenant of ["north", "south"]) {
            yield* directory.backend.applyAction({ name: "enroll", id: tenant, parameters: { id: tenant } });
            const refs = (view: BoundOntology, objectType: string, name: string) =>
                view.backend
                    .query({
                        select: [
                            sub("rows", {
                                from: { source: { objectType }, binding: "r" },
                                select: [
                                    selectField("id", field("r", "id")),
                                    selectField("ref", field("r", name)),
                                ],
                            }),
                        ],
                    })
                    .pipe(Effect.map(({ rows }) => rows as { id: string; ref: OntologyReference }[]));
            const rows = yield* refs(directory, "Tenant", "workspace");
            const home = yield* directory.open(rows.find((r) => r.id === tenant)!.ref);
            for (const id of ["a", "b"])
                yield* home.backend.applyAction({
                    name: "add",
                    id,
                    parameters: { id, title: tenant, secret: "private" },
                });
            const children = yield* refs(home, "Doc", "app");
            const within = new Set();
            for (const child of children) {
                const view = yield* home.open(child.ref);
                const result = (yield* view.backend.executeFunction("read", {})) as {
                    board: string;
                    source: string;
                };
                expect(result).toMatchObject({
                    rows: [
                        { id: "a", title: tenant },
                        { id: "b", title: tenant },
                    ],
                    count: 2,
                    parentObject: { objectType: "Doc", primaryKey: child.id },
                });
                expect(JSON.stringify(result)).not.toContain("private");
                within.add(result.board);
                ids.add(result.board);
            }
            expect(within.size).toBe(1);
        }
        expect(ids.size).toBe(2);
    }).pipe(Effect.provide(memory))
);

it.live("aliases route the same key to independent sources and preserve their permissions", () =>
    Effect.gen(function* () {
        const props = { id: s.string(), name: s.string() };
        const people = s.ontology({
            id: "people",
            objectTypes: { User: s.objectType({ primaryKey: "id", properties: props }) },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({ parameters: props, program: (args) => [createObject("User", args)] }),
            }),
        });
        const contract = compose({
            id: "desk",
            imports: {
                sales: alias(people, {
                    objectTypes: { User: "Customer" },
                    actionTypes: { add: "addCustomer" },
                }),
                support: alias(people, { objectTypes: { User: "Agent" }, actionTypes: { add: "addAgent" } }),
            },
        });
        const source = makeImplementation({ ontology: people });
        const app = provide(contract, { sales: source, support: makeImplementation({ ontology: people }) });
        const graph = build(app);
        const host = yield* makeHost({});
        yield* host.deploy("app", decodeGraph(encodeGraph(graph), graph.id));
        const binding = yield* host.bind("app", app.ontology);
        const view = yield* binding.get({});
        for (const type of ["Customer", "Agent"]) {
            const receipt = yield* view.backend.applyAction({
                id: "new-" + type,
                name: "add" + type,
                parameters: { id: "1", name: type === "Customer" ? "User" : "Annie" },
            });
            expect(receipt.affected).toEqual([{ objectType: type, keys: ["1"] }]);
        }
        const names = (type: string) =>
            sub(type, {
                from: { source: { objectType: type }, binding: "u" },
                ...(type === "Customer" && { where: eq(field("u", "name"), literal("User")) }),
                select: [selectField("User", field("u", "name"))],
            });
        expect(yield* view.backend.query({ select: [names("Customer"), names("Agent")] })).toEqual({
            Customer: [{ User: "User" }],
            Agent: [{ User: "Annie" }],
        });
        const read = yield* view.backend.query(objectSubset("Customer"));
        expect(read.rows.map((r) => r.value.name)).toEqual(["User"]);
        const restricted = yield* view.projected({
            objectTypes: { Customer: ["id"], Agent: ["id", "name"] },
        });
        expect(yield* Effect.isFailure(restricted.backend.query({ select: [names("Customer")] }))).toBe(true);
        expect(yield* restricted.backend.query({ select: [names("Agent")] })).toEqual({
            Agent: [{ User: "Annie" }],
        });
    }).pipe(Effect.scoped, Effect.provide(memory))
);

it.effect("views from one module share a private store without installing its other exports", () =>
    Effect.gen(function* () {
        const scoring = module({
            build() {
                const source = makeImplementation({ ontology: scores });
                return {
                    write: projected(source, { actionTypes: ["score"] }),
                    read: projected(source, { objectTypes: ["Score"] }),
                    private: makeImplementation({ ontology: s.ontology({ id: "unmounted" }) }),
                };
            },
        });
        const { read, write } = provide(scoring, {});
        const app = compose({ id: "app", imports: { read, write } });
        const graph = decodeGraph(encodeGraph(build(app)));
        const nodes = Object.values(graph.nodes);
        expect(nodes.filter((n) => n.implementation.kind === "owned")).toHaveLength(1);
        expect(Object.keys(graph.nodes[graph.root]!.imports).sort()).toEqual(["read", "write"]);
        expect(encodeGraph(graph)).not.toContain("unmounted");
        const host = yield* makeHost();
        yield* host.deploy("app", graph);
        const client = yield* (yield* host.bind("app", app.ontology)).get({});
        yield* client.backend.applyAction({ name: "score", id: "first", parameters: { id: "a", points: 3 } });
        expect(yield* points(client.backend)).toEqual([3]);
        const isolated = compose({ id: "separate", imports: { read, write: provide(scoring, {}).write } });
        expect(
            Object.values(build(isolated).nodes).filter((n) => n.implementation.kind === "owned")
        ).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(memory))
);
