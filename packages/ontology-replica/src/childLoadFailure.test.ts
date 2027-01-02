import { it } from "@effect/vitest";
import { objectExecutor, BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect } from "vitest";
import { makeReplica, replicaStateSource } from "./testing.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

// A child replica (an app's replica fed by its device server) hears when its parent's backend
// refuses a load for good, such as a user without access to the data, and fails that subset's
// readers instead of leaving them waiting for rows that will not come. The child's other
// subsets keep syncing.

const type = (name: string) => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [type("Secret"), type("Open")],
};
const secret: CompiledSubset = { objectType: "Secret", query: {} };
const secretWindow: CompiledSubset = {
    objectType: "Secret",
    query: { orderBy: [{ field: field("id"), direction: "asc" }], limit: 100 },
};
const open: CompiledSubset = { objectType: "Open", query: {} };
const openRows = [{ key: "a", value: { id: "a" } }];

const fixture = (name: string) =>
    Effect.gen(function* () {
        const owner = yield* makeReplica({
            namespace: `child-failure-owner-${name}`,
            ir,
            tables: yield* Memory.make(),
            execute: () => Effect.void,
            backend: makeOntologyBackend({
                ir,
                name: "upstream",
                sourceId: "upstream",
                supportsIdempotency: false,
                applyAction: () => Effect.die("Unexpected action"),
                executeFunction: () => Effect.void,
                execute: objectExecutor((request) =>
                    Effect.gen(function* () {
                        const subset = yield* compileObjectSubset(ir, request);
                        if (subset.objectType === "Secret")
                            return yield* new BackendError({
                                operation: "upstream.load",
                                kind: "Forbidden",
                                retryable: false,
                                message: "This operation is not permitted.",
                            });
                        return { complete: true, rows: evaluateQuery(openRows, subset.query ?? {}) };
                    })
                ),
            }),
        });
        const child = yield* makeReplica({
            namespace: `child-failure-child-${name}`,
            ir,
            tables: yield* Memory.make(),
            source: replicaStateSource(owner),
            execute: () => Effect.void,
        });
        const sync = (subset: CompiledSubset) =>
            Effect.gen(function* () {
                yield* child.demand(subset);
                yield* child.syncSubset(subset);
                return (yield* child.loadSubset(subset.objectType, subset.query)).map((row) => row.value);
            }).pipe(
                Effect.map((rows) => ({ rows })),
                Effect.catch((error) => Effect.succeed({ refused: error.kind, message: error.message })),
                Effect.timeoutOption("2 seconds"),
                Effect.map((outcome) => (outcome._tag === "Some" ? outcome.value : "still waiting"))
            );
        return { sync };
    });

const refused = { refused: "Forbidden", message: "This operation is not permitted." };
const synced = { rows: [{ id: "a" }] };

for (const [name, subset] of [
    ["whole", secret],
    ["ordered window", secretWindow],
] as const)
    it.live(`a refused ${name} subset in the first view fails its readers, and others still sync`, () =>
        Effect.scoped(
            Effect.gen(function* () {
                const { sync } = yield* fixture(`first-${name}`);
                expect(yield* sync(subset)).toEqual(refused);
                expect(yield* sync(open)).toEqual(synced);
            })
        )
    );

it.live("a refused subset added to an open view fails its readers, and others still sync", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { sync } = yield* fixture("added");
            expect(yield* sync(open)).toEqual(synced);
            expect(yield* sync(secret)).toEqual(refused);
            expect(yield* sync(open)).toEqual(synced);
        })
    )
);
