import { inputPath } from "@party-stack/ontology-spec";
import { Effect, Exit } from "effect";
import { field } from "../model.js";
import { installModule, retireLayouts } from "../module/install.js";
import { compiledModel } from "../ontology/model.js";
import { makeOntologyStorage } from "../ontology/storage.js";
import { eq } from "../table-api.js";
import { notes, v1 } from "./notes.js";
import type { TablesService } from "../tables.js";

/** A pure field rename preserves both a scalar index and an unrelated unique
 * constraint. The same physical row can be read under its original encoding. */
export const runRenameContract = Effect.fnUntraced(function* (tables: TablesService) {
    const base = { namespace: "rename", tables };
    const index = (column: string) => [
        {
            name: "byText",
            kind: "ordered" as const,
            objectType: "Note",
            expressions: [inputPath(column), inputPath("id")],
        },
    ];
    const first = yield* installModule({ ...base, module: { ...v1, indexes: index("body") } });
    const original = compiledModel(first.model).stores.get(first.model.objects.Note!)!.table;
    yield* tables.ensureIndex(original, { name: "custom", unique: true, field: field("body") });
    yield* tables.putMany(
        original,
        ["text", "a\u0000b", "𝄞"].map((body, i) => ({ key: String(i), value: { id: String(i), body } }))
    );
    const second = { ...notes("1", "content"), revision: "next" };
    const request = {
        ...base,
        module: { ...second, indexes: index("content"), migrations: [{ id: "rename", from: v1 }] },
    };
    const changed = yield* installModule(request);
    if (changed.state.layout.objects.Note!.table !== original.name || changed.state.dataGeneration !== 2)
        throw new Error("The alias must reuse the table while invalidating old journal payloads.");
    const { model } = yield* installModule(request);
    const note = model.objects.Note!;
    const table = compiledModel(model).stores.get(note)!.table;
    const storage = makeOntologyStorage(model, tables);
    const page = yield* storage.query(note, { orderBy: [{ field: field("content") }], limit: 1 });
    if (page.length !== 1 || page[0]!.value.content !== "a\u0000b")
        throw new Error("The sparse remainder lost its alias or its order.");
    yield* storage.put(note, { id: "1", content: "changed" });
    const found = yield* storage.query(note, { where: eq(field("content"), "changed") });
    if (found.length !== 1 || found[0]!.key !== "1" || (yield* tables.get(original, "1"))?.body !== "changed")
        throw new Error("The new write did not update the original field.");
    if (!Exit.isFailure(yield* Effect.exit(tables.put(table, "4", { id: "4", content: "changed" }))))
        throw new Error("A logical rename discarded a unique index.");
    const release = {
        ...notes("1", "value"),
        revision: "last",
        migrations: [
            { id: "rename", from: v1 },
            { id: "move", from: second },
        ],
    };
    const third = yield* installModule({ ...base, module: release });
    const later = makeOntologyStorage(third.model, tables);
    if (
        (yield* later.get(third.model.objects.Note!, "1"))?.value !== "changed" ||
        (yield* retireLayouts({ ...base, throughGeneration: 2 })) !== 0
    )
        throw new Error("Reopening a second rename lost the stored field or retired a live layout.");
});
