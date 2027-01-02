import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { prepareOwnedUpgrade } from "@party-stack/ontology-backend/owned";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { schema as s, owned, compose, implementOntology } from "@party-stack/ontology-spec";
import { updateObject, deleteObject } from "@party-stack/ontology-spec/program";
import { cast } from "@party-stack/ontology-spec/query";
import {
    build,
    buildModule,
    generateMigration,
    readModuleState,
    revisionGuard,
} from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { authenticatedHost, session } from "./installation.fixture.js";
import { activateModule } from "./subscriptions.js";
import { makeHost } from "./index.js";

const fields = { id: s.string(), points: s.string() };
const scores = s.ontology({
    id: "game",
    objectTypes: { Score: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        play: s.actionType({ parameters: fields, program: (args) => [createObject("Score", args)] }),
    }),
});
const ranked = s.ontology({
    id: "game",
    objectTypes: {
        Score: s.objectType({ primaryKey: "id", properties: { id: s.string(), points: s.integer() } }),
    },
});
const levels = implementOntology(
    s.ontology({
        id: "levels",
        objectTypes: {
            Level: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        },
    })
);
const first = implementOntology(scores);
const updated = implementOntology(ranked, {
    migrations: [
        generateMigration(first, ranked, {
            objects: { Score: (r) => ({ ...r, points: cast(r.points, "integer") }) },
            actions: { play: false },
        }),
    ],
});
it.effect(
    "an existing authority can adopt a component, then upgrade independently without moving its data",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            const user = { user: "player" };
            yield* host.deploy("game", build(first));
            const original = yield* (yield* host.bind("game", scores)).get(user);
            yield* original.backend.applyAction({
                id: "first",
                name: "play",
                parameters: { id: "one", points: "42" },
            });
            const combined = owned(compose({ id: "game", imports: { game: first, levels } }));
            yield* host.deploy("game", build(combined));
            const second = yield* (yield* host.bind("game", combined.ontology)).get(user);
            expect((yield* readObjects(second.backend, objectSubset("Score"))).rows[0]?.value.points).toBe(
                "42"
            );
            const target = owned(compose({ id: "game", imports: { game: updated, levels } }));
            yield* host.deploy("game", build(target));
            const current = yield* (yield* host.bind("game", target.ontology)).get(user);
            expect((yield* readObjects(current.backend, objectSubset("Score"))).rows[0]?.value.points).toBe(
                42
            );
            const missing = owned(compose({ id: "game", imports: { game: updated } }));
            expect((yield* Effect.flip(host.deploy("game", build(missing)))).kind).toBe("SchemaMismatch");
            expect((yield* readObjects(current.backend, objectSubset("Score"))).rows[0]?.value.points).toBe(
                42
            );
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

const configured = implementOntology(scores, { objects: { Score: [{ id: "one", points: "31" }] } });
const nextScore = s.ontology({
    id: "game",
    objectTypes: {
        Score: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), points: s.integer() },
            lifecycle: { update: "change", delete: "remove" },
        }),
    },
    actionTypes: ({ objectReference }) => ({
        change: s.actionType({
            parameters: { item: objectReference("Score"), points: s.integer() },
            program: ({ item, points }) => [updateObject(item, { points })],
        }),
        remove: s.actionType({
            parameters: { item: objectReference("Score") },
            program: ({ item }) => [deleteObject(item)],
        }),
    }),
});
const scoreRelease = (points?: number) =>
    implementOntology(nextScore, {
        migrations: [
            generateMigration(first, nextScore, {
                objects: { Score: (r) => ({ ...r, points: cast(r.points, "integer") }) },
                actions: { play: false },
            }),
        ],
        objects: { Score: points === undefined ? [] : [{ id: "one", points }] },
    });
const releaseWith = (points?: number) =>
    owned(compose({ id: "game", imports: { game: scoreRelease(points), levels } }));
it.effect("a managed row can migrate, update and retire when a sibling is installed", ({ expect }) =>
    Effect.gen(function* () {
        const site = yield* authenticatedHost();
        const user = { user: "installer" };
        yield* site.deploy("game", build(configured), session(user.user));
        const old = yield* (yield* site.bind("game", scores)).get(user);
        expect((yield* readObjects(old.backend, objectSubset("Score"))).rows).toMatchObject([
            { value: { points: "31" } },
        ]);
        for (const points of [31, 42, undefined]) {
            const bundle = releaseWith(points);
            yield* site.deploy("game", build(bundle), session(user.user));
            const current = yield* (yield* site.bind("game", bundle.ontology)).get(user);
            const rows = (yield* readObjects(current.backend, objectSubset("Score"))).rows;
            expect(rows.map((r) => r.value)).toEqual(points === undefined ? [] : [{ id: "one", points }]);
        }
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("online promotion cannot take ownership of an edit made during backfill", ({ expect }) =>
    Effect.gen(function* () {
        const runtime = yield* (yield* Platform).acquire({ owner: "game", namespace: "tenant" });
        const namespace = "scores";
        const options = {
            namespace,
            installation: { deployment: "game", node: "scores", instance: "first", installedBy: "installer" },
        };
        const target = buildModule(scoreRelease(41));
        yield* Effect.scoped(
            Effect.gen(function* () {
                const prior = yield* activateModule(buildModule(configured), options);
                const state = readModuleState(runtime.tables, namespace);
                const before = (yield* state)!;
                const upgrade = yield* prepareOwnedUpgrade({
                    namespace,
                    module: target.manifest,
                    expected: revisionGuard(before),
                    operationId: "upgrade",
                });
                for (let i = 0; i < 10 && (yield* upgrade.status).phase !== "ready"; i++)
                    yield* upgrade.advance({ limit: 1 });
                expect((yield* upgrade.status).phase).toBe("ready");
                const change = (points: string) =>
                    prior.backend.storage.transaction((tx) => tx.put("Score", { id: "one", points }));
                yield* change("64");
                const promote = Effect.gen(function* () {
                    for (let i = 0; i < 10 && (yield* upgrade.status).phase !== "active"; i++)
                        yield* upgrade.advance({ desired: "active", limit: 1 });
                });
                const rejected = yield* Effect.flip(promote);
                expect(rejected).toMatchObject({
                    kind: "Conflict",
                    retryable: false,
                    message: expect.stringMatching(/managed object/),
                });
                expect(yield* state).toEqual(before);
                expect(yield* prior.backend.storage.read((tx) => tx.get("Score", "one"))).toMatchObject({
                    points: "64",
                });
                // Resolving the conflict releases the same operation. No partial
                // ownership update or new logical generation is required.
                yield* change("31");
                yield* promote;
                expect((yield* upgrade.status).phase).toBe("active");
            }).pipe(Effect.provideService(Runtime, runtime))
        );
        const next = yield* activateModule(target, options).pipe(Effect.provideService(Runtime, runtime));
        expect(yield* next.backend.storage.read((tx) => tx.get("Score", "one"))).toMatchObject({
            points: 41,
        });
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
