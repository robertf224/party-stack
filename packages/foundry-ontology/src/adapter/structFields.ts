import { ObjectTypesV2 } from "@osdk/foundry.ontologies";
import { resolveType } from "@party-stack/ontology-spec/utils";
import type { PropertyIdentifier } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

/** A scalar field of a struct property, which Foundry filters, groups and measures by its
 * struct-field identifier. */
export interface StructField {
    readonly kind: string;
    /** Whether Foundry's `eq`, `in` and ranges on it match exactly what storage matches. */
    readonly exact: boolean;
}
/** Struct fields by path joined with `.`, such as `details.status`. */
export type StructFields = ReadonlyMap<string, StructField>;

/** Kinds Foundry compares exactly without any render hint. Checked for integers and
 * timestamps; the other numbers and dates are indexed the same way. Booleans weren't checked,
 * so they need the hint as strings do. */
const exactKinds = new Set(["integer", "float", "double", "date", "timestamp"]);
/** Kinds a struct field can hold that Foundry filters and groups. */
const scalarKinds = new Set(["string", "boolean", ...exactKinds]);

const present = (ir: OntologyIR, type: TypeDef) => {
    const resolved = resolveType(ir, type);
    return resolved.kind === "optional" ? resolveType(ir, resolved.value.type) : resolved;
};

/**
 * The scalar fields of the definition's struct properties. Foundry matches `eq` and `in` on a
 * string struct field only when it has the Selectable render hint: without it they match no
 * row and ranges compare word tokens, with no error either way. So a string field counts as
 * exact only when `selectable` names it. Two-segment paths into anything else, such as a
 * geopoint, an attachment or a list of structs, aren't struct fields.
 */
export function structFields(
    ir: OntologyIR,
    definition: ObjectTypeDef,
    selectable: ReadonlySet<string> = new Set()
): StructFields {
    const fields = new Map<string, StructField>();
    for (const property of definition.properties) {
        const struct = present(ir, property.type);
        if (struct.kind !== "struct") continue;
        for (const field of struct.value.fields) {
            const kind = present(ir, field.type).kind;
            if (!scalarKinds.has(kind)) continue;
            const key = `${property.name}.${field.name}`;
            fields.set(key, { kind, exact: exactKinds.has(kind) || selectable.has(key) });
        }
    }
    return fields;
}

/** The two-segment field paths filters mention, joined with `.`: storage fields and row
 * references alike. */
export function mentionedPaths(...filters: unknown[]): ReadonlySet<string> {
    const paths = new Set<string>();
    const visit = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (typeof node !== "object" || node === null) return;
        const record = node as Record<string, unknown>;
        const path =
            record._tag === "Field"
                ? record.path
                : record.kind === "getAt"
                  ? (record.value as { path?: unknown } | undefined)?.path
                  : undefined;
        if (Array.isArray(path) && path.length === 2) paths.add(path.join("."));
        Object.values(record).forEach(visit);
    };
    filters.forEach(visit);
    return paths;
}

/** Whether the filters compare a struct field Foundry compares exactly only with the
 * Selectable hint, and so whether its hints are worth asking for. */
export const needsHints = (structs: StructFields, ...filters: unknown[]) => {
    const unhinted = [...structs].filter(([, field]) => !field.exact);
    if (!unhinted.length) return false;
    const mentioned = mentionedPaths(...filters);
    return unhinted.some(([key]) => mentioned.has(key));
};

/**
 * The struct fields Foundry indexes for exact matching, from the object type's metadata:
 * the ones carrying the Selectable render hint. Without them a string struct field's
 * comparisons stay local in reads, and aggregates that need one are refused.
 */
export async function loadSelectableStructFields(
    client: OntologyClient,
    objectType: string,
    signal?: AbortSignal
): Promise<ReadonlySet<string>> {
    const metadata = await ObjectTypesV2.get(
        signal ? { ...client, fetch: (input, init) => client.fetch(input, { ...init, signal }) } : client,
        client.ontologyRid,
        objectType
    );
    const selectable = new Set<string>();
    for (const [name, property] of Object.entries(metadata.properties)) {
        const dataType = property.dataType as {
            type: string;
            structFieldTypes?: readonly {
                apiName: string;
                typeClasses?: readonly { kind: string; name: string }[];
            }[];
        };
        if (dataType.type !== "struct") continue;
        for (const field of dataType.structFieldTypes ?? [])
            if (
                field.typeClasses?.some(
                    (typeClass) =>
                        typeClass.kind.toLowerCase() === "render_hint" &&
                        typeClass.name.toUpperCase() === "SELECTABLE"
                )
            )
                selectable.add(`${name}.${field.apiName}`);
    }
    return selectable;
}

/** A property or a struct field as Foundry's search and aggregate requests name it. */
export interface Target {
    /** The path joined with `.`, which is also how Foundry names it in a group. */
    readonly key: string;
    readonly path: readonly string[];
    readonly identifier: PropertyIdentifier;
    /** Whether Foundry compares it exactly: always for a property; see `StructField`. */
    readonly exact: boolean;
    /** The struct field's kind; unknown here for a property. */
    readonly kind?: string;
}

/** A one-segment path's property, or a two-segment path's declared struct field. */
export function target(path: readonly string[], structs: StructFields): Target | undefined {
    if (path.length === 1)
        return { key: path[0]!, path, identifier: { type: "property", apiName: path[0]! }, exact: true };
    if (path.length !== 2) return undefined;
    const key = path.join(".");
    const field = structs.get(key);
    if (!field) return undefined;
    return {
        key,
        path,
        identifier: { type: "structField", propertyApiName: path[0]!, structFieldApiName: path[1]! },
        exact: field.exact,
        kind: field.kind,
    };
}

/** A property by name, as requests have always sent it, and a struct field by identifier. */
export const on = ({ identifier }: Target) =>
    identifier.type === "property" ? { field: identifier.apiName } : { propertyIdentifier: identifier };
