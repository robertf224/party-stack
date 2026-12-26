import { Effect } from "effect";
import { compiledModel } from "../ontology/model.js";
import { indexKeys } from "../query/indexes.js";
import { checked } from "./layout.js";
import type { Transaction } from "../tables.js";
import type { Installation, Prepared } from "./layout.js";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";

type Scalar = "string" | "integer" | "double" | "boolean" | "date" | "timestamp";
interface ValueDomain {
    readonly id: string;
    readonly name: string;
    /** The portable string enum has exactly these members. Other constraints stay in the codec. */
    readonly values?: readonly string[];
}
interface ColumnType {
    readonly kind: Scalar | "encoded";
    readonly optional: boolean;
    readonly domain?: ValueDomain;
    /** A flat list of non-null scalars. Drivers without arrays keep the portable value. */
    readonly element?: { readonly kind: Scalar; readonly domain?: ValueDomain };
}

/** All coordinates are logical. Physical SQL identifiers belong to the driver.
 * Keep every property ID, including fields stored with a portable codec. */
export interface ColumnLayout {
    readonly table: string;
    readonly objectType?: string;
    readonly primaryKey: string;
    readonly columns: readonly (ColumnType & {
        readonly name: string;
        readonly id: string;
        /** The portable remainder can still carry the original property name. */
        readonly storedAs?: string;
    })[];
    readonly indexes: readonly {
        readonly name: string;
        readonly kind: "membership" | "ordered";
        readonly keys: readonly { readonly property: string; readonly size: boolean }[];
    }[];
}

function columnType(ir: OntologyIR, input: TypeDef, allowList = true): ColumnType {
    let type = input;
    let optional = false;
    let domain: ValueDomain | undefined;
    const seen = new Set<TypeDef>();
    for (;;) {
        if (seen.has(type)) throw new Error("Circular column reference.");
        seen.add(type);
        const current = type;
        switch (current.kind) {
            case "reference": {
                const named = ir.types.find((t) => t.name === current.value.name)!;
                domain ??= { id: named.id ?? named.name, name: named.name };
                type = named.type;
                break;
            }
            case "objectReference": {
                const target = ir.objectTypes.find((t) => t.name === current.value.objectType)!;
                type = target.properties.find((p) => p.name === target.primaryKey)!.type;
                break;
            }
            case "optional":
                optional = true;
                type = current.value.type;
                break;
            case "list": {
                if (allowList) {
                    const item = columnType(ir, current.value.elementType, false);
                    if (!item.optional && item.kind !== "encoded")
                        return {
                            optional,
                            kind: "encoded",
                            element: { kind: item.kind, ...(item.domain && { domain: item.domain }) },
                        };
                }
                return { optional, kind: "encoded" };
            }
            case "integer":
            case "boolean":
            case "date":
            case "timestamp":
            case "string":
            case "float":
            case "double": {
                if (domain && current.kind === "string" && current.value.constraint?.kind === "enum")
                    domain = {
                        ...domain,
                        values: current.value.constraint.value.options.map((o) => o.value),
                    };
                return {
                    optional,
                    kind: current.kind === "float" ? "double" : current.kind,
                    ...(domain && { domain }),
                };
            }
            default:
                return { optional, kind: "encoded" };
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
        objectType: object.name,
        primaryKey: object.definition.primaryKey,
        columns: object.definition.properties.map((p) => ({
            id: p.id ?? p.name,
            name: p.name,
            ...(Object.hasOwn(state.layout.objects[object.name]?.fields ?? {}, p.name) && {
                storedAs: state.layout.objects[object.name]!.fields![p.name],
            }),
            ...columnType(ir, p.type),
        })),
        indexes: state.indexes
            .filter((i) => i.objectType === object.name)
            .map((i) => ({ name: i.name, kind: i.kind, keys: indexKeys(i) })),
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
