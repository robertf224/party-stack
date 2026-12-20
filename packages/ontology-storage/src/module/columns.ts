import { Effect } from "effect";
import { compiledModel } from "../ontology/model.js";
import { checked } from "./layout.js";
import type { Transaction } from "../tables.js";
import type { Installation, Prepared } from "./layout.js";
import type { ModuleIndex, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

/** All coordinates are logical. Physical SQL identifiers belong to the driver.
 * Keep every property ID, including fields stored with a portable codec. */
export interface ColumnLayout {
    readonly table: string;
    readonly primaryKey: string;
    readonly columns: readonly {
        readonly name: string;
        readonly id: string;
        /** The portable remainder can still carry the original property name. */
        readonly storedAs?: string;
        readonly kind: "string" | "integer" | "double" | "boolean" | "date" | "timestamp" | "encoded";
        readonly optional: boolean;
    }[];
    readonly indexes: readonly ModuleIndex[];
}

function columnType(ir: OntologyIR, input: TypeDef) {
    let type = input;
    let optional = false;
    const seen = new Set<TypeDef>();
    for (;;) {
        if (seen.has(type)) throw new Error("Circular column reference.");
        seen.add(type);
        const current = type;
        switch (current.kind) {
            case "ref":
                type = ir.types.find((t) => t.name === current.value.name)!.type;
                break;
            case "objectReference": {
                const target = ir.objectTypes.find((t) => t.name === current.value.objectType)!;
                type = target.properties.find((p) => p.name === target.primaryKey)!.type;
                break;
            }
            case "optional":
                optional = true;
                type = current.value.type;
                break;
            case "integer":
            case "boolean":
            case "date":
            case "timestamp":
            case "string":
                return { optional, kind: current.kind };
            case "float":
            case "double":
                return { optional, kind: "double" as const };
            default:
                return { optional, kind: "encoded" as const };
        }
    }
}

export function columnLayouts({
    model,
    state,
}: Pick<Installation, "model" | "state">): readonly ColumnLayout[] {
    const { stores, ir } = compiledModel(model);
    return Array.from(stores, ([object, store]) => ({
        table: store.table.name,
        primaryKey: object.definition.primaryKey,
        columns: object.definition.properties.map((p) => ({
            id: p.id ?? p.name,
            name: p.name,
            ...(Object.hasOwn(state.layout.objects[object.name]?.fields ?? {}, p.name) && {
                storedAs: state.layout.objects[object.name]!.fields![p.name],
            }),
            ...columnType(ir, p.type),
        })),
        indexes: state.indexes.filter((i) => i.objectType === object.name),
    }));
}

/** New tables can be prepared before a copy starts. Never modify an active
 * layout during staging. Reconcile shared tables under the activation fence. */
export const prepareColumns = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    staging = false
) {
    if (!tx.prepareColumns) return;
    const active =
        staging && prepared.source
            ? new Set([...compiledModel(prepared.source).stores.values()].map((s) => s.table.name))
            : undefined;
    const plans = yield* checked(() => columnLayouts(prepared));
    for (const plan of plans) if (!active?.has(plan.table)) yield* tx.prepareColumns(plan);
});
