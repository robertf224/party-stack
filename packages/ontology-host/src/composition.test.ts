import { it } from "@effect/vitest";
import { makeOntologyBackend, type OntologyBackendService } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { defineModule, provide, replicated, schema as s, shared } from "@party-stack/ontology-spec";
import { eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { bindingReader, makeHost, moduleBindings, type Provider } from "./index.js";

const context = { type: s.struct({ tenant: s.string(), user: s.string() }) };
const caller = { tenant: "one", user: "alice" };
const memory = Runtimes.layer(MemoryRuntime.layer);
const allow = () => Effect.succeed(true);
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
const storage = defineModule({ ontology: scores });
const board = shared("leaderboard", storage);
const events = provide(replicated(scores), { upstream: storage });
const round = s.ontology({
    id: "match",
    actionTypes: { record: s.actionType({ parameters }) },
    functions: { standings: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
});
const match = { ontology: round, params: { match: s.string() } };
const game = defineModule({
    ...match,
    provider: { name: "game", version: "1" },
    imports: { events: scores, board: scores },
});
const lobby = s.ontology({
    id: "lobby",
    context,
    actionTypes: { play: s.actionType({ parameters: { ...parameters, match: s.string() } }) },
    functions: {
        standings: s.functionSignature({ parameters: { match: s.string() }, returnType: s.unknown() }),
        totals: s.functionSignature({ parameters: {}, returnType: s.unknown() }),
    },
});
const home = defineModule({
    ontology: lobby,
    key: ["tenant"],
    provider: { name: "lobby", version: "1" },
    imports: { round: match, board: scores },
});
const application = provide(home, { round: provide(game, { events, board }), board });
const scoreRows = objectSubset("Score");
const points = (backend: OntologyBackendService) =>
    backend
        .query(scoreRows)
        .pipe(Effect.map((r) => r.rows.map((row) => row.value.points).sort((a, b) => Number(a) - Number(b))));

const games: Provider = {
    version: "1",
    open: ({ ontology, partition, params }) =>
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
                            const imports = yield* moduleBindings(game);
                            const local = yield* imports.events.get();
                            const global = yield* imports.board.get();
                            // Separate idempotent submissions. Retry the same pair after any partial success.
                            const receipt = yield* local.backend.applyAction({
                                ...invocation,
                                name: "score",
                            });
                            const id = JSON.stringify([params.match, invocation.id]);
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
                            const { events, board } = yield* moduleBindings(game);
                            return {
                                here: yield* points((yield* events.get()).backend),
                                all: yield* points((yield* board.get()).backend),
                            };
                        })
                    ),
            })
        ),
};
const lobbies: Provider = {
    version: "1",
    open: ({ ontology, partition }) =>
        Effect.succeed(
            makeOntologyBackend({
                ir: ontology,
                name: "lobby",
                sourceId: partition.namespace,
                networks: [],
                supportsIdempotency: true,
                scan: () => Effect.succeed({ rows: [], complete: true }),
                applyAction: (invocation) =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const { round } = yield* moduleBindings(home);
                            const { match, ...parameters } = invocation.parameters;
                            const local = yield* round.get({ match: String(match) });
                            return yield* local.backend.applyAction({
                                ...invocation,
                                name: "record",
                                parameters,
                            });
                        })
                    ),
                executeFunction: (name, parameters) =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const { round, board } = yield* moduleBindings(home);
                            if (name === "totals") return yield* points((yield* board.get()).backend);
                            const local = yield* round.get({ match: String(parameters.match) });
                            return yield* local.backend.executeFunction("standings", {});
                        })
                    ),
            })
        ),
};

it.live(
    "one lobby has private per-match replicas and a shared leaderboard within each tenant",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost({
                authorize: ({ params }) => Effect.succeed(params.match !== "blocked"),
                providers: { game: games, lobby: lobbies },
            });
            yield* host.deploy("play", build(application));
            const binding = yield* host.bind("play", lobby);
            const { backend, ir } = yield* binding.get(caller);
            expect(ir.objectTypes).toHaveLength(0);
            const play = (match: string, points: number) =>
                backend.applyAction({
                    name: "play",
                    id: "turn-1",
                    parameters: { id: "player", points, match },
                });
            yield* play("a", 4);
            yield* play("b", 8);
            yield* play("a", 4);
            expect(yield* backend.executeFunction("totals", {})).toEqual([4, 8]);
            expect(yield* backend.executeFunction("standings", { match: "a" })).toEqual({
                here: [4],
                all: [4, 8],
            });
            const peer = yield* binding.get({ ...caller, user: "blair" });
            expect(yield* peer.backend.executeFunction("standings", { match: "b" })).toEqual({
                here: [8],
                all: [4, 8],
            });
            expect(yield* Effect.isFailure(play("blocked", 10))).toBe(true);
            const other = yield* binding.get({ ...caller, tenant: "two" });
            expect(yield* other.backend.executeFunction("standings", { match: "a" })).toEqual({
                here: [],
                all: [],
            });
            expect(yield* Effect.isFailure(backend.query(scoreRows))).toBe(true);
            expect(yield* Effect.isFailure(host.bind("play", scores))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory), Effect.timeout("10 seconds")),
    15000
);

it.live(
    "a native module function can correlate independent authorized imports through the shared planner",
    () =>
        Effect.gen(function* () {
            const directory = s.ontology({
                id: "directory",
                context,
                functions: { compare: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
            });
            const module = defineModule({
                ontology: directory,
                key: ["tenant"],
                imports: { east: scores, west: scores },
                functions: { compare: { external: "compare", version: "1" } },
            });
            const site = (name: string) =>
                defineModule({ ontology: scores, provider: { name, version: "1" } });
            const graph = build(provide(module, { east: site("east"), west: site("west") }));
            const siteProvider = (points: number): Provider => ({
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
                authorize: allow,
                providers: { east: siteProvider(12), west: siteProvider(40) },
                functions: {
                    externalFunctions: {
                        compare: {
                            version: "1",
                            run: () =>
                                Effect.scoped(
                                    Effect.gen(function* () {
                                        const subset = yield* moduleBindings({ imports: { east: scores } });
                                        expect(Object.keys(subset)).toEqual(["east"]);
                                        expect(
                                            yield* Effect.isFailure(
                                                moduleBindings({ imports: { west: lobby } })
                                            )
                                        ).toBe(true);
                                        const sources = yield* moduleBindings(module);
                                        const east = yield* sources.east.get();
                                        const west = yield* sources.west.get();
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
                },
            });
            yield* host.deploy("compare", graph);
            const binding = yield* host.bind("compare", directory);
            const { backend } = yield* binding.get(caller);
            expect(yield* backend.executeFunction("compare", {})).toEqual({
                scores: [{ points: 12, other: [{ points: 40 }] }],
            });
            expect(yield* Effect.isFailure(backend.query(query))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory))
);
