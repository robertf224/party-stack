import { it } from "@effect/vitest";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { defineModule, provide, replicated, schema as s } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { makeHost, moduleBindings, type Provider } from "./index.js";

const coordinates = { x: s.integer(), y: s.integer(), zoom: s.integer() };
const tile = s.ontology({
    id: "tile",
    objectTypes: {
        Marker: s.objectType({ primaryKey: "id", properties: { id: s.string(), ...coordinates } }),
    },
});
const tiles = { ontology: tile, params: coordinates };
const world = s.ontology({
    id: "world",
    context: { type: s.struct({ tenant: s.string(), player: s.string() }) },
    functions: { around: s.functionSignature({ parameters: coordinates, returnType: s.unknown() }) },
});
const map = defineModule({
    ontology: world,
    key: ["tenant"],
    imports: { tiles },
    functions: { around: { external: "around", version: "1" } },
});
const cached = provide(replicated(tiles), {
    upstream: defineModule({ ...tiles, provider: { name: "terrain", version: "1" } }),
});
const graph = build(provide(map, { tiles: cached }));
const markers = objectSubset("Marker");

it.live(
    "moving one cell reuses the adjacent and overview tiles, without sharing a player's replica",
    () =>
        Effect.gen(function* () {
            const opened: string[] = [];
            const terrain: Provider = {
                version: "1",
                open: ({ partition, params }) =>
                    Effect.sync(() => {
                        opened.push(partition.namespace);
                        const row = { key: "pin", value: { id: "pin", ...params } };
                        return makeOntologyBackend({
                            name: "terrain",
                            sourceId: partition.namespace,
                            ir: tile,
                            networks: [],
                            supportsIdempotency: false,
                            scan: (request) =>
                                compileObjectSubset(tile, request).pipe(
                                    Effect.map(({ query }) => ({
                                        rows: evaluateQuery([row], query ?? {}),
                                        complete: true,
                                    }))
                                ),
                            applyAction: () => Effect.die("unexpected action"),
                            executeFunction: () => Effect.die("unexpected function"),
                        });
                    }),
            };
            const host = yield* makeHost({
                authorize: ({ params }) => Effect.succeed(params.x !== 9),
                providers: { terrain },
                functions: {
                    externalFunctions: {
                        around: {
                            version: "1",
                            run: (_tx, params) =>
                                Effect.scoped(
                                    Effect.gen(function* () {
                                        const x = Number(params.x),
                                            y = Number(params.y),
                                            zoom = Number(params.zoom);
                                        const { tiles } = yield* moduleBindings(map);
                                        // A finite neighborhood selected at runtime. Neighboring
                                        // views can overlap without cyclic package imports.
                                        return yield* Effect.forEach(
                                            [
                                                { x, y, zoom },
                                                { x: x + 1, y, zoom },
                                                {
                                                    x: Math.floor(x / 2),
                                                    y: Math.floor(y / 2),
                                                    zoom: zoom - 1,
                                                },
                                            ],
                                            (coordinate) =>
                                                Effect.gen(function* () {
                                                    const view = yield* tiles.get(coordinate);
                                                    return (yield* view.backend.query(markers)).rows[0]!
                                                        .value;
                                                }),
                                            { concurrency: "unbounded" }
                                        );
                                    })
                                ),
                        },
                    },
                },
            });
            yield* host.deploy("play", graph);
            const lobby = yield* host.bind("play", world);
            const visit = (tenant: string, player: string, x: number) =>
                Effect.scoped(
                    Effect.gen(function* () {
                        const view = yield* lobby.get({ tenant, player });
                        return yield* view.backend.executeFunction("around", { x, y: 2, zoom: 3 });
                    })
                );
            expect(yield* visit("red", "a", 0)).toEqual([
                { id: "pin", x: 0, y: 2, zoom: 3 },
                { id: "pin", x: 1, y: 2, zoom: 3 },
                { id: "pin", x: 0, y: 1, zoom: 2 },
            ]);
            expect(opened).toHaveLength(3);
            expect(yield* visit("red", "a", 1)).toEqual([
                { id: "pin", x: 1, y: 2, zoom: 3 },
                { id: "pin", x: 2, y: 2, zoom: 3 },
                { id: "pin", x: 0, y: 1, zoom: 2 },
            ]);
            expect(opened).toHaveLength(4);
            yield* visit("red", "b", 0);
            expect(opened).toHaveLength(7);
            expect(new Set(opened).size).toBe(4);
            yield* visit("blue", "a", 0);
            expect(new Set(opened).size).toBe(7);
            expect(yield* Effect.isFailure(visit("red", "a", 8))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(Runtimes.layer(MemoryRuntime.layer)), Effect.timeout(8000)),
    10000
);
