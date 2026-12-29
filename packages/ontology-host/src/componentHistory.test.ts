import { it } from "@effect/vitest";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { schema as s, owned, compose, implementation } from "@party-stack/ontology-spec";
import { cast } from "@party-stack/ontology-spec/query";
import { build, generateMigration } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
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
const levels = implementation({
    ontology: s.ontology({
        id: "levels",
        objectTypes: {
            Level: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        },
    }),
});
const first = implementation({ ontology: scores });
const updated = implementation({
    ontology: ranked,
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
            expect((yield* second.backend.query(objectSubset("Score"))).rows[0]?.value.points).toBe("42");
            const target = owned(compose({ id: "game", imports: { game: updated, levels } }));
            yield* host.deploy("game", build(target));
            const current = yield* (yield* host.bind("game", target.ontology)).get(user);
            expect((yield* current.backend.query(objectSubset("Score"))).rows[0]?.value.points).toBe(42);
            const missing = owned(compose({ id: "game", imports: { game: updated } }));
            expect((yield* Effect.flip(host.deploy("game", build(missing)))).kind).toBe("SchemaMismatch");
            expect((yield* current.backend.query(objectSubset("Score"))).rows[0]?.value.points).toBe(42);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
