import { it } from "@effect/vitest";
import { adapter, schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect } from "vite-plus/test";
import { ownedFixture } from "./testing.js";

const namespace = "inputs";
const guest = adapter("directory", "books", { imports: { version: s.string() } });
const ref = s.ontologyReference("directory");
const ir = s.ontology({
    id: "app",
    objectTypes: {
        Source: s.objectType({ primaryKey: "id", properties: { id: s.string(), data: ref } }),
        Folder: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), at: s.timestamp(), copies: s.list(s.struct({ data: ref })) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { version: s.string() },
            program: ({ version }) => [
                createObject("Source", { id: version, data: createOntology(guest, { version }) }),
            ],
        }),
        unused: s.actionType({ parameters: {} }),
    }),
});
const inputs = {
    imports: [{ name: "version", displayName: "version", type: s.string().ir }],
    types: [],
    objectKeys: {},
};
const parameters = new Map([["directory", { inputs }]]);
const table = Table.make<{ version: string; inputs: { version: string }; owners?: number }>({
    name: JSON.stringify(["backend", namespace, "instances"]),
});
const start = (tables: TablesService, instanceParameters = parameters) =>
    ownedFixture({
        tables,
        namespace,
        ir,
        instanceParameters,
        mutators: {
            unused: (tx) =>
                tx.captureOntologyInputs!({ ontology: "directory", id: "dropped" }, { version: "draft" }),
        },
    });
const folder = (id: string, ...refs: OntologyReference[]) => ({
    id,
    at: Temporal.Instant.fromEpochMilliseconds(0),
    copies: refs.map((data) => ({ data })),
});
const add = Effect.fnUntraced(function* (backend: Effect.Success<ReturnType<typeof start>>, version: string) {
    yield* backend.applyAction({ id: version, name: "add", parameters: { version } });
    return (yield* backend.storage.read((tx) => tx.get("Source", version)))!.data as OntologyReference;
});

it.effect(
    "only final durable roots retain inputs through copies, moves, replacement, rollback and expiry",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const backend = yield* start(tables);
            const { storage } = backend;
            const a = yield* add(backend, "one");
            const active = (yield* backend.instanceInputs!(a))!;
            const b = yield* add(backend, "two");
            yield* backend.applyAction({ id: "dropped", name: "unused", parameters: {} });
            expect(yield* tables.keys(table)).toHaveLength(2);
            const get = (ref: OntologyReference) =>
                backend.instanceInputs!(ref).pipe(Effect.map((x) => x?.values.version));
            // A move across two joined writers with no intermediate owner.
            yield* tables.withTransaction(
                Effect.gen(function* () {
                    yield* storage.inTransaction((tx) => tx.delete("Source", "one"));
                    yield* storage.inTransaction((tx) => tx.append("Folder", [folder("first", a, a)]));
                })
            );
            expect(yield* get(a)).toBe("one");
            yield* storage.transaction((tx) => tx.put("Folder", folder("backup", a)));
            yield* storage.transaction((tx) =>
                tx.patch("Folder", "first", [{ path: ["copies"], value: [{ data: b }] }])
            );
            yield* storage.transaction((tx) => tx.delete("Source", "two"));
            expect(yield* get(a)).toBe("one");
            expect(yield* get(b)).toBe("two");
            yield* Effect.flip(
                tables.withTransaction(
                    Effect.gen(function* () {
                        yield* storage.inTransaction((tx) => tx.delete("Folder", "backup"));
                        return yield* Effect.fail("abort");
                    })
                )
            );
            expect(yield* get(a)).toBe("one");
            yield* storage.transaction((tx) => tx.put("Folder", folder("backup", b, b)));
            expect(yield* Effect.isFailure(get(a))).toBe(true);
            expect(yield* get(b)).toBe("two");
            yield* storage.transaction((tx) => tx.put("Folder", folder("stale", a)));
            expect(yield* Effect.isFailure(active.check)).toBe(true);
            yield* storage.transaction((tx) => tx.delete("Folder", "stale"));
            // Receipt replay after deletion must never resurrect the allocation.
            yield* backend.applyAction({ id: "one", name: "add", parameters: { version: "one" } });
            expect(yield* Effect.isFailure(get(a))).toBe(true);
            const expire = storage.transaction((tx) =>
                tx.expire("Folder", { by: "at", before: Temporal.Instant.fromEpochMilliseconds(1), limit: 1 })
            );
            expect(yield* expire).toHaveLength(1);
            expect(yield* get(b)).toBe("two");
            expect(yield* expire).toHaveLength(1);
            expect(yield* Effect.isFailure(get(b))).toBe(true);
            expect(yield* tables.keys(table)).toEqual([]);
        }).pipe(Effect.scoped)
);
it.effect(
    "upgrade counts every page of legacy owners once and sweeps abandoned inputs without scanning again on reopen",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const old = { ontology: "directory", id: "kept" };
            const record = { version: moduleFingerprint(inputs), inputs: { version: "legacy" } };
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const legacy = yield* ownedFixture({ tables, namespace, ir });
                    yield* legacy.storage.transaction((tx) =>
                        tx.append(
                            "Folder",
                            Array.from({ length: 265 }, (_, i) => folder(String(i), old, old))
                        )
                    );
                })
            );

            for (const id of ["kept", ...Array.from({ length: 300 }, (_, i) => String(i))])
                yield* tables.put(table, JSON.stringify(["directory", id]), record);
            const key = JSON.stringify(["directory", "kept"]);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const active = yield* start(tables);
                    expect(yield* tables.keys(table)).toEqual([key]);
                    expect((yield* tables.get(table, key))?.owners).toBe(265);
                    expect((yield* active.instanceInputs!(old))?.values.version).toBe("legacy");
                    yield* active.storage.transaction((tx) => tx.delete("Folder", "2"));
                })
            );
            const current = yield* start(tables);
            expect((yield* tables.get(table, key))?.owners).toBe(264);
            yield* current.storage.transaction((tx) =>
                tx.expire("Folder", {
                    by: "at",
                    before: Temporal.Instant.fromEpochMilliseconds(1),
                    limit: 300,
                })
            );
            expect(yield* tables.keys(table)).toEqual([]);
        }).pipe(Effect.scoped)
);
