import { cloneDefinition } from "./clone.js";
import {
    actionParameterId,
    actionTypeId,
    functionId,
    linkTypeId,
    objectTypeId,
    propertyId,
    valueTypeId,
} from "./ids.js";
import { validate } from "./validate.js";
import type { OntologyIR } from "./generated/types.js";

type RowEdits<A> = {
    readonly create?: readonly A[];
    /** Complete replacement rows, matched by definition ID. */
    readonly update?: readonly A[];
    readonly remove?: readonly string[];
};

type Collections = "objectTypes" | "actionTypes" | "linkTypes" | "functions" | "types";
/** A batch of definition edits. Property and parameter lists belong to
 * their enclosing metadata rows. Omitted rows and descriptor fields survive.
 * A descriptor field is cleared only by an explicit null. */
export type OntologyPatch = {
    readonly [K in Collections]?: RowEdits<OntologyIR[K][number]>;
} & {
    readonly [K in Exclude<keyof OntologyIR, Collections | "id">]?: OntologyIR[K] | null;
};

function byId<A>(name: string, rows: readonly A[], identify: (row: A) => string) {
    const result = new Map<string, A>();
    for (const row of rows) {
        const id = identify(row);
        if (!id || result.has(id)) throw new TypeError(`Invalid or duplicate ${name} ID: ${id}.`);
        result.set(id, row);
    }
    return result;
}

function applyRows<A>(
    name: string,
    old: readonly A[],
    edits: RowEdits<A> | undefined,
    identify: (row: NoInfer<A>) => string
): A[] {
    const rows = byId(name, old, identify);
    const changed = new Set<string>();
    const check = (id: string, exists: boolean) => {
        if (!id || changed.has(id)) throw new TypeError(`Expected one edit per ${name} ID: ${id}.`);
        if (rows.has(id) !== exists)
            throw new TypeError(`${exists ? "Unknown" : "Existing"} ${name} ID: ${id}.`);
        changed.add(id);
    };
    for (const row of edits?.update ?? []) {
        const key = identify(row);
        check(key, true);
        rows.set(key, row);
    }
    for (const key of edits?.remove ?? []) {
        check(key, true);
        rows.delete(key);
    }
    for (const row of edits?.create ?? []) {
        const key = identify(row);
        check(key, false);
        rows.set(key, row);
    }
    return [...rows.values()];
}

/** Build an independent candidate, then validate the whole batch so links
 * and actions can change alongside their object types. This is an authoring
 * operation. Deployment must still guard the source version, check data and
 * invocation compatibility, authorize the edit and verify provider support. */
export function applyOntologyPatch(base: OntologyIR, patch: OntologyPatch): OntologyIR {
    if (Object.hasOwn(patch, "id")) throw new TypeError("A patch cannot change the ontology ID.");
    const { objectTypes, actionTypes, linkTypes, types, functions, ...descriptor } = patch;
    const candidate: OntologyIR = {
        ...base,
        objectTypes: applyRows("object type", base.objectTypes, objectTypes, objectTypeId),
        actionTypes: applyRows("action type", base.actionTypes, actionTypes, actionTypeId),
        linkTypes: applyRows("link type", base.linkTypes, linkTypes, linkTypeId),
        types: applyRows("value type", base.types, types, valueTypeId),
        functions: applyRows("function", base.functions, functions, functionId),
    };
    for (const key of ["displayName", "description", "policy", "context"] as const) {
        const value = descriptor[key];
        if (value === null) delete candidate[key];
        else if (value !== undefined) Object.assign(candidate, { [key]: value });
    }
    for (const obj of candidate.objectTypes) byId(obj.name + " property", obj.properties, propertyId);
    for (const action of candidate.actionTypes)
        byId(action.name + " parameter", action.parameters, actionParameterId);
    const validation = validate(candidate);
    if (validation.kind === "err")
        throw new TypeError(
            validation.value
                .map((issue) => [issue.path?.join("."), issue.message].filter(Boolean).join(": "))
                .join("\n")
        );
    return cloneDefinition(candidate);
}
