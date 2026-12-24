import { it } from "@effect/vitest";
import { makeOntologyBackend, type OntologyBackendService } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import {
    defineModule,
    provide,
    replicated,
    schema as s,
    shared,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { type BoundOntology, bindingReader, makeHost, moduleContext, type Provider } from "./index.js";

const context = { type: s.struct({ tenant: s.string(), user: s.string() }), partition: [["tenant"]] };
const caller = { tenant: "one", user: "alice" };
const memory = Runtimes.layer(MemoryRuntime.layer);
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
const game = defineModule({
    ontology: round,
    version: "1.2.0",
    external: true,
    imports: { events: scores, board: scores },
});
const lobby = s.ontology({
    id: "lobby",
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
const home = defineModule({
    ontology: lobby,
    imports: { board: scores, match: { ontology: round, version: "^1.0.0" } },
    functions: { totals: { external: "totals", version: "1" } },
});
const application = provide(home, { match: provide(game, { events, board }), board });
const scoreRows = objectSubset("Score");
const points = (backend: OntologyBackendService) =>
    backend
        .query(scoreRows)
        .pipe(Effect.map((r) => r.rows.map((row) => row.value.points).sort((a, b) => Number(a) - Number(b))));

const games: Provider = {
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
                            const { imports, ontologies } = yield* moduleContext(game);
                            const local = yield* ontologies.open(imports.events);
                            const global = yield* ontologies.open(imports.board);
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
                            const { imports, ontologies } = yield* moduleContext(game);
                            return {
                                here: yield* points((yield* ontologies.open(imports.events)).backend),
                                all: yield* points((yield* ontologies.open(imports.board)).backend),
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
    return yield* view.ontologies.open(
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
                        const { context, imports, ontologies } = yield* moduleContext(home);
                        expect(context.tenant).toBe(caller.tenant);
                        // @ts-expect-error A version constraint does not create a private access path.
                        expect(imports.match).toBeUndefined();
                        expect(JSON.parse(JSON.stringify(context))).toEqual(caller);
                        ids.push(imports.board.id);
                        const global = yield* ontologies.open(imports.board);
                        const round = yield* ontologies.open(source!);
                        expect(yield* round.backend.executeFunction("standings", {})).toEqual({
                            here: [4],
                            all: [4, 8],
                        });
                        const handler = yield* moduleContext({ ontology: lobby });
                        expect(
                            yield* Effect.isFailure(handler.ontologies.open({ ...source!, id: "forged" }))
                        ).toBe(true);
                        expect((yield* handler.ontologies.open(source!)).backend.sourceId).toBe(
                            round.backend.sourceId
                        );
                        const saved = ontologies.open(imports.board);
                        escaped = Effect.scoped(Effect.isFailure(saved));
                        return yield* points(global.backend);
                    })
                );
            const host = yield* makeHost({
                providers: {
                    match: {
                        ...games,
                        open: (input) =>
                            Effect.gen(function* () {
                                const { imports } = yield* moduleContext(game);
                                ids.push(imports.board.id);
                                return yield* games.open(input);
                            }),
                    },
                },
                functions: { externalFunctions: { totals: { version: "1", run: totals } } },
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
            const other = yield* binding.get({ ...caller, tenant: "two" });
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
    "a native module function can correlate independent authorized imports through the shared planner",
    () =>
        Effect.gen(function* () {
            const directory = s.ontology({
                id: "directory",
                context: {
                    ...context,
                    type: s.struct({ tenant: s.string(), user: s.string(), east: s.string() }),
                },
                functions: { compare: s.functionSignature({ parameters: {}, returnType: s.unknown() }) },
            });
            const module = defineModule({
                ontology: directory,
                imports: { east: scores, west: scores },
                functions: { compare: { external: "compare", version: "1" } },
            });
            const site = defineModule({ ontology: scores, external: true });
            const graph = build(provide(module, { east: site, west: site }));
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
                providers: {
                    scores: {
                        version: "1",
                        open: (request) =>
                            siteProvider(
                                request.node === graph.nodes[graph.root]!.imports.east!.target ? 12 : 40
                            ).open(request),
                    },
                },
                functions: {
                    externalFunctions: {
                        compare: {
                            version: "1",
                            run: () =>
                                Effect.scoped(
                                    Effect.gen(function* () {
                                        const subset = yield* moduleContext({ imports: { east: scores } });
                                        expect(subset.context).toEqual({ ...caller, east: "region" });
                                        expect(Object.keys(subset.imports)).toEqual(["east"]);
                                        expect(subset.imports.east.ontology).toBe("scores");
                                        expect(
                                            yield* Effect.isFailure(
                                                moduleContext({ imports: { west: lobby } })
                                            )
                                        ).toBe(true);
                                        const { imports, ontologies } = yield* moduleContext(module);
                                        const east = yield* ontologies.open(imports.east);
                                        const west = yield* ontologies.open(imports.west);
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
            const { backend } = yield* binding.get({ ...caller, east: "region" });
            expect(yield* backend.executeFunction("compare", {})).toEqual({
                scores: [{ points: 12, other: [{ points: 40 }] }],
            });
            expect(yield* Effect.isFailure(backend.query(query))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory))
);
