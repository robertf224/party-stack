import { it } from "@effect/vitest";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import {
    defineModule,
    provide,
    cachedProxy,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { eq, field, literal, sub, selectField } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { providerEnvironment } from "./projection.js";
import { makeHost, type Provider } from "./index.js";

const coordinates = { x: s.integer(), y: s.integer(), zoom: s.integer() };
const tile = s.ontology({
    id: "tile",
    objectTypes: {
        Marker: s.objectType({ primaryKey: "id", properties: { id: s.string(), ...coordinates } }),
    },
});
const atlas = s.ontology({
    id: "atlas",
    objectTypes: {
        Cell: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), tile: s.ontologyReference(tile) },
        }),
    },
});
const world = s.ontology({
    id: "world",
    context: { type: s.struct({ tenant: s.string(), player: s.string() }), partition: [["tenant"]] },
    functions: { around: s.functionSignature({ parameters: coordinates, returnType: s.unknown() }) },
});
const map = defineModule({
    ontology: world,
    imports: { atlas },
    functions: { around: { external: "around", version: "1" } },
});
const cached = provide(cachedProxy(tile), { upstream: defineModule({ ontology: tile, external: true }) });
const graph = build(
    provide(map, { atlas: provide(defineModule({ ontology: atlas, external: true }), { tile: cached }) })
);
const cells = [
    { x: 0, y: 2, zoom: 3 },
    { x: 1, y: 2, zoom: 3 },
    { x: 2, y: 2, zoom: 3 },
    { x: 0, y: 1, zoom: 2 },
    { x: 8, y: 2, zoom: 3 },
    { x: 4, y: 1, zoom: 2 },
];
const idFor = ({ x, y, zoom }: (typeof cells)[number]) => [x, y, zoom].join("/");
const directory: Provider = {
    version: "1",
    open: ({ partition }) =>
        Effect.succeed(
            makeOntologyBackend({
                ir: atlas,
                name: "atlas",
                supportsIdempotency: false,
                sourceId: partition.namespace,
                scan: (selection) =>
                    compileObjectSubset(atlas, selection).pipe(
                        Effect.map(({ query }) => ({
                            complete: true,
                            rows: evaluateQuery(
                                cells.map((point) => {
                                    const id = idFor(point);
                                    return { key: id, value: { id, tile: { ontology: "tile", id } } };
                                }),
                                query ?? {}
                            ),
                        }))
                    ),
                applyAction: () => Effect.die("unexpected action"),
                executeFunction: () => Effect.die("unexpected function"),
            })
        ),
};
const markers = objectSubset("Marker");

it.live(
    "moving one cell reuses the adjacent and overview tiles, without sharing a player's replica",
    () =>
        Effect.gen(function* () {
            const opened: string[] = [];
            const terrain: Provider = {
                version: "1",
                open: ({ partition, reference }) =>
                    Effect.sync(() => {
                        opened.push(partition.namespace);
                        const coords = cells.find((c) => idFor(c) === reference?.id)!;
                        const row = { key: "pin", value: { id: "pin", ...coords } };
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
                providers: { tile: terrain, atlas: directory },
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
                                        const { env, open } = yield* providerEnvironment(map);
                                        const index = yield* open(env.atlas);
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
                                                    const result = yield* index.backend.query({
                                                        select: [
                                                            sub("rows", {
                                                                from: {
                                                                    source: { objectType: "Cell" },
                                                                    binding: "cell",
                                                                },
                                                                where: eq(
                                                                    field("cell", "id"),
                                                                    literal(idFor(coordinate))
                                                                ),
                                                                select: [
                                                                    selectField(
                                                                        "tile",
                                                                        field("cell", "tile")
                                                                    ),
                                                                ],
                                                            }),
                                                        ],
                                                    });
                                                    const ref = (
                                                        result.rows as { tile: OntologyReference }[]
                                                    )[0]?.tile;
                                                    if (!ref)
                                                        return yield* new BackendError({
                                                            kind: "NotFound",
                                                            operation: "around",
                                                            message: "Missing tile.",
                                                            retryable: false,
                                                        });
                                                    const view = yield* index.open(ref);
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
