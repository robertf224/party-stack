import { it } from "@effect/vitest";
import { inputPath, Expression, Type, recordExpression } from "@party-stack/ontology-spec";
import { Effect, Exit } from "effect";
import { expect } from "vitest";
import { configurationError } from "../errors.js";
import * as Memory from "../memory/tables.js";
import { compiledModel, makeStorageModel } from "../ontology/model.js";
import { makeOntologyStorage } from "../ontology/storage.js";
import { contentAndPins, notes, v1, v2 } from "../testing/notes.js";
import { runRenameContract } from "../testing/rename.js";
import { installModule, readModuleState, retireLayouts } from "./install.js";

it.effect("logical field names reuse the original encoding", () =>
    Effect.flatMap(Memory.make(), runRenameContract)
);
const namespace = "notes";
const original = { id: "a", body: "2" };
const index = {
    name: "byPin",
    kind: "ordered" as const,
    objectType: "Note",
    expressions: [inputPath("pinned"), inputPath("id")],
};

it.effect("activation, rollback, index installation, reader fencing and retirement are independent", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const options = { namespace, tables };
        const first = yield* installModule({ ...options, module: v1, expected: null });
        const old = makeOntologyStorage(first.model, tables);
        const note = first.model.objects.Note!;
        yield* old.put(note, original);
        const change = {
            ...options,
            module: { ...contentAndPins, indexes: [index] },
            expected: { revision: "1", generation: 1 },
        };
        const failure = yield* Effect.exit(
            installModule({ ...change, activate: () => configurationError("upgrade", "activation failed") })
        );
        expect(Exit.isFailure(failure)).toBe(true);
        expect(yield* old.get(note, "a")).toEqual(original);
        expect(yield* readModuleState(tables, namespace)).toEqual(first.state);
        const updated = yield* installModule(change);
        const current = makeOntologyStorage(updated.model, tables);
        const converted = updated.model.objects.Note!;
        expect(yield* current.get(converted, "a")).toEqual({ id: "a", content: "2", pinned: false });
        expect(yield* tables.indexes(compiledModel(updated.model).stores.get(converted)!.table)).toEqual([
            expect.objectContaining({ field: expect.objectContaining({ path: ["pinned"] }) }),
        ]);
        expect(Exit.isFailure(yield* Effect.exit(old.get(note, "a")))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(old.put(note, { ...original, body: "lost" })))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(installModule(change)))).toBe(true);
        expect((yield* installModule({ ...options, module: change.module })).changed).toBe(false);
        expect(Exit.isFailure(yield* Effect.exit(retireLayouts({ ...options, throughGeneration: 2 })))).toBe(
            true
        );
        expect(yield* retireLayouts({ ...options, throughGeneration: 1 })).toBe(1);
        expect(yield* retireLayouts({ ...options, throughGeneration: 1 })).toBe(0);
        expect(yield* current.get(converted, "a")).toEqual({ id: "a", content: "2", pinned: false });
    })
);

it.effect("an invalid value after the first copy page leaves the prior layout and data intact", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const options = { namespace, tables };
        const first = yield* installModule({ ...options, module: v2 });
        const model = first.model;
        const old = makeOntologyStorage(model, tables);
        const note = model.objects.Note!;
        yield* old.transaction((tx) =>
            Effect.gen(function* () {
                for (let i = 0; i < 300; i++)
                    yield* tx.put(note, {
                        id: String(i).padStart(3, "0"),
                        content: i === 299 ? "bad" : String(i),
                        pinned: true,
                    });
            })
        );
        const priority = Expression.cast({ target: "integer", expression: inputPath("content") });
        const module = {
            ...notes("3", "priority", Type.integer({})),
            migrations: [
                {
                    id: "convert",
                    from: v2,
                    objects: {
                        Note: recordExpression({
                            id: inputPath("id"),
                            priority,
                            pinned: inputPath("pinned"),
                        }),
                    },
                },
            ],
        };
        expect(Exit.isFailure(yield* Effect.exit(installModule({ ...options, module })))).toBe(true);
        expect(yield* readModuleState(tables, namespace)).toEqual(first.state);
        expect(yield* old.query(note)).toHaveLength(300);
        yield* old.put(note, { id: "299", content: "299", pinned: false });
        const result = yield* installModule({ ...options, module });
        const rows = yield* makeOntologyStorage(result.model, tables).query(result.model.objects.Note!);
        expect(rows.map((row) => row.value)).toEqual(
            Array.from({ length: 300 }, (_, i) => ({
                id: String(i).padStart(3, "0"),
                priority: i,
                pinned: i !== 299,
            }))
        );
    })
);

it.effect("existing unversioned data requires a precise adoption declaration", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const model = yield* makeStorageModel({ namespace, ir: v1.ontology });
        yield* makeOntologyStorage(model, tables).put(model.objects.Note!, original);
        const options = { tables, namespace, module: contentAndPins };
        expect(Exit.isFailure(yield* Effect.exit(installModule(options)))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(installModule({ ...options, adopt: ["2"] })))).toBe(true);
        const result = yield* installModule({ ...options, adopt: ["1", "2"] });
        expect(yield* makeOntologyStorage(result.model, tables).get(result.model.objects.Note!, "a")).toEqual(
            { id: "a", content: "2", pinned: false }
        );
    })
);

it.effect(
    "code-only releases and rollback keep layout identities, while an edited migration is rejected",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const release = (id: string) =>
                installModule({ namespace, tables, module: { ...contentAndPins, implementation: { id } } });
            const first = yield* release("a");
            const second = yield* release("b");
            expect(first.state.layout.objects).toEqual(second.state.layout.objects);
            expect(second.plan.steps).toEqual([]);
            const rollback = yield* release("a");
            expect(rollback.state.release).toBe(first.state.release);
            expect(rollback.state.layout.generation).toBe(3);
            const modified = {
                ...contentAndPins,
                migrations: [
                    {
                        ...contentAndPins.migrations[0],
                        objects: {
                            Note: recordExpression({
                                id: inputPath("id"),
                                content: inputPath("body"),
                                pinned: Expression.literal({ value: true }),
                            }),
                        },
                    },
                ],
            };
            expect(
                Exit.isFailure(yield* Effect.exit(installModule({ namespace, tables, module: modified })))
            ).toBe(true);
            expect(yield* readModuleState(tables, namespace)).toEqual(rollback.state);
        })
);

it.effect("a new optional property cannot inherit a renamed field's bytes", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const config = { namespace, tables };
        const first = yield* installModule({ ...config, module: v1 });
        yield* makeOntologyStorage(first.model, tables).put(first.model.objects.Note!, original);
        const renamed = { ...notes("1", "content"), revision: "rename" };
        const edge = { id: "move", from: v1 };
        const next = yield* installModule({ ...config, module: { ...renamed, migrations: [edge] } });
        expect(next.state.layout.objects.Note!.table).toBe(first.state.layout.objects.Note!.table);
        const current = yield* installModule({
            ...config,
            module: {
                revision: "add-new",
                ontology: {
                    ...renamed.ontology,
                    objectTypes: renamed.ontology.objectTypes.map((object) => ({
                        ...object,
                        properties: [
                            ...object.properties,
                            {
                                id: "new-text",
                                name: "body",
                                displayName: "body",
                                type: Type.optional({ type: Type.string({}) }),
                            },
                        ],
                    })),
                },
                migrations: [edge, { id: "new-field", from: renamed }],
            },
        });
        expect(current.state.layout.objects.Note!.table).not.toBe(next.state.layout.objects.Note!.table);
        const object = current.model.objects.Note!;
        const store = makeOntologyStorage(current.model, tables);
        expect(yield* store.get(object, "a")).toEqual({ id: "a", content: "2" });
        yield* store.put(object, { id: "a", content: "2", body: "new" });
        expect(yield* store.get(object, "a")).toEqual({ id: "a", content: "2", body: "new" });
    })
);

it.effect(
    "function artifacts can be rolled back without rewinding data or rebinding an implementation ID",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const ontology = {
                ...v1.ontology,
                functions: [
                    { name: "title", displayName: "Title", parameters: [], returnType: Type.string({}) },
                ],
            };
            const install = (id: string, artifact: string) =>
                installModule({
                    tables,
                    namespace,
                    module: {
                        revision: v1.revision,
                        ontology,
                        implementation: {
                            id,
                            functions: { title: { artifact, export: "main", version: artifact } },
                        },
                    },
                });
            const initial = yield* install("a", "old");
            yield* makeOntologyStorage(initial.model, tables).put(initial.model.objects.Note!, original);
            const current = yield* install("b", "new");
            yield* makeOntologyStorage(current.model, tables).put(current.model.objects.Note!, {
                ...original,
                body: "newer",
            });
            expect(Exit.isFailure(yield* Effect.exit(install("a", "new")))).toBe(true);
            expect(yield* readModuleState(tables, namespace)).toEqual(current.state);
            const restored = yield* install("a", "old");
            expect(restored.state.release).toEqual(initial.state.release);
            expect(restored.state.dataGeneration).toEqual(initial.state.dataGeneration);
            expect(
                yield* makeOntologyStorage(restored.model, tables).get(restored.model.objects.Note!, "a")
            ).toEqual({ ...original, body: "newer" });
        })
);
