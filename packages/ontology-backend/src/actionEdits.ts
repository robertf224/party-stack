import { Effect, Schema } from "effect";
import type { BackendError } from "./errors.js";
import type { OwnedReadTransaction, OwnedStorageTransaction, OwnedWriteTransaction } from "./owned.js";
import type { ObjectTypeDef } from "@party-stack/ontology-spec";

const fields = Schema.Record(Schema.String, Schema.Unknown);
const objectType = Schema.NonEmptyString;
const key = Schema.Union([Schema.String, Schema.Finite]);
const remove = Schema.Struct({ kind: Schema.Literal("delete"), objectType, key });

export const snapshotEdits = Schema.Array(
    Schema.Union([
        Schema.Struct({ kind: Schema.Literal("create"), objectType, value: fields }),
        Schema.Struct({ kind: Schema.Literal("update"), objectType, key, changes: fields }),
        remove,
    ])
);
export const transactionEdits = Schema.Array(
    Schema.Union([Schema.Struct({ kind: Schema.Literal("put"), objectType, value: fields }), remove])
);

type Fields = Record<string, unknown>;
type Writes = {
    readonly types: ReadonlyMap<string, ObjectTypeDef>;
    readonly invalid: (kind?: "InvalidResponse" | "Forbidden" | "NotFound") => BackendError;
    readonly verify: (
        type: ObjectTypeDef,
        values: Fields,
        previous?: Fields
    ) => Effect.Effect<void, BackendError>;
} & (
    | { readonly tx: OwnedWriteTransaction; readonly view?: never; readonly edits: typeof snapshotEdits.Type }
    | {
          readonly tx: OwnedStorageTransaction;
          readonly view: OwnedReadTransaction;
          readonly edits: typeof transactionEdits.Type;
      }
);

/** The caller determines the transaction lifetime. Both styles of JavaScript
 * action check the object shape and handle provenance here, inside that
 * transaction. A whole-object write must account for every field it replaces. */
export const applyEdits = Effect.fnUntraced(function* (writes: Writes) {
    const { tx, types, invalid } = writes;
    for (const edit of writes.edits) {
        const type = types.get(edit.objectType);
        if (!type) return yield* invalid();
        let previous: Fields | undefined;
        if (edit.kind !== "create") {
            const id = "key" in edit ? edit.key : edit.value[type.primaryKey];
            if (typeof id !== "number" && typeof id !== "string") return yield* invalid();
            if (writes.view) {
                previous = yield* writes.tx.get(type.name, id, { forUpdate: true });
                if (previous) {
                    const row = yield* writes.view.get(type.name, id);
                    if (
                        !row ||
                        Object.entries(previous).some(([k, v]) => v !== undefined && !Object.hasOwn(row, k))
                    )
                        return yield* invalid("Forbidden");
                }
            } else {
                previous = yield* tx.get(type.name, id);
                if (!previous) return yield* invalid("NotFound");
            }
            if (edit.kind === "delete") {
                if (previous) yield* tx.delete(type.name, id);
                continue;
            }
        }
        const values = edit.kind === "update" ? edit.changes : edit.value;
        for (const name of Object.keys(values)) {
            if (
                (edit.kind === "update" && name === type.primaryKey) ||
                !type.properties.some((p) => p.name === name)
            )
                return yield* invalid();
        }
        yield* writes.verify(type, values, previous);
        if (edit.kind === "update")
            yield* tx.patch(
                type.name,
                edit.key,
                Object.entries(values).map(([name, value]) => ({ path: [name], value }))
            );
        else if (previous) yield* tx.put(type.name, values);
        // A hidden object can appear to be missing. An insert must still fail
        // on collision instead of replacing that object.
        else yield* tx.append(type.name, [values]);
    }
});
