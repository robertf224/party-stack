import { it } from "@effect/vitest";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Exit, Scope } from "effect";
import { expect, vi } from "vitest";
import { dehydrateReplica } from "./hydration.js";
import { makeReplica } from "./service.js";

const ir = s.ontology({
    objectTypes: {
        Item: s.objectType({ primaryKey: "id", properties: { id: s.string(), name: s.string() } }),
    },
});
const subset = objectSubset("Item");
const query = objectDocument(subset);
const setup = Effect.gen(function* () {
    const source = yield* ownedFixture({
        namespace: "origin",
        ir,
        tables: yield* Memory.make(),
        mutators: {},
    });
    const write = (name: string) => source.storage.transaction((tx) => tx.put("Item", { id: "a", name }));
    yield* write("before");
    const replica = yield* makeReplica({
        namespace: "request",
        ir,
        tables: yield* Memory.make(),
        backend: source,
        live: false,
    });
    expect(yield* dehydrateReplica(replica, query)).toBeUndefined();
    yield* replica.demand.acquire(subset);
    expect(yield* dehydrateReplica(replica, objectDocument(subset, ["id"]))).toBeUndefined();
    const hydrate = yield* dehydrateReplica(replica, query);
    expect(hydrate).toBeDefined();
    const tables = yield* Memory.make();
    const options = { namespace: "device", ir, tables, backend: source, live: false, hydrate };
    return { write, options };
});

it.effect(
    "a new replica resumes the exact page cursor, including a commit in transit, without rescanning",
    () =>
        Effect.gen(function* () {
            const { write, options } = yield* setup;
            yield* write("during");
            const scans = vi.spyOn(options.backend, "execute");
            const scope = yield* Scope.make();
            const device = yield* makeReplica(options).pipe(Scope.provide(scope));
            expect(yield* device.get("Item", "a")).toMatchObject({ name: "before" });
            yield* device.demand.acquire(subset).pipe(Scope.provide(scope));
            expect(yield* device.get("Item", "a")).toMatchObject({ name: "during" });
            expect(scans).not.toHaveBeenCalled();
            yield* Scope.close(scope, Exit.void);
            const reopened = yield* makeReplica(options);
            expect(yield* reopened.get("Item", "a")).toMatchObject({ name: "during" });
        })
);
it.effect("an unrelated, revoked or damaged page cannot populate a fresh cache", () =>
    Effect.gen(function* () {
        const { options } = yield* setup;
        for (const override of [
            { accessRevision: "new-grant" },
            { context: { user: "other" } },
            { backend: { ...options.backend, sourceId: "unrelated" } },
            { ir: { ...ir, id: "changed" } },
            { hydrate: options.hydrate!.slice(0, -4) },
        ]) {
            const device = yield* makeReplica({ ...options, tables: yield* Memory.make(), ...override });
            expect(yield* device.get("Item", "a")).toBeUndefined();
            yield* device.demand.acquire(subset);
            expect(yield* device.get("Item", "a")).toMatchObject({ name: "before" });
        }
    })
);

it.effect(
    "a source without replay supplies local data but requires revalidation, even with stale reads enabled",
    () =>
        Effect.gen(function* () {
            const { write, options } = yield* setup;
            yield* write("later");
            const device = yield* makeReplica({
                ...options,
                backend: { ...options.backend, changes: undefined },
                demand: { refresh: { maxStaleAgeMs: 600000 } },
            });
            expect(yield* device.get("Item", "a")).toMatchObject({ name: "before" });
            expect(yield* dehydrateReplica(device, query)).toBeUndefined();
            yield* device.demand.acquire(subset);
            expect(yield* device.get("Item", "a")).toMatchObject({ name: "later" });
        })
);
