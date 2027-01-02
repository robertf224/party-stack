import { resolveType } from "@party-stack/ontology-spec/utils";
import { Predicate, Result } from "effect";
import type { OntologyIR, OntologyReference, EgressReference, TypeDef } from "@party-stack/ontology-spec";

type Leaf = Extract<
    TypeDef,
    {
        kind:
            | "subscription"
            | "objectReference"
            | "ontologyReference"
            | "egressReference"
            | "attachment"
            | "encrypted";
    }
>;
type Path = readonly (string | number)[];

/** A handle must be found, stored and decorated through the same schema paths.
 * Scans keep the path for validation issues. Copies rebuild only declared
 * containers, including both the portable and in-memory forms of Result. */
function walk(
    ir: OntologyIR,
    definition: TypeDef,
    value: unknown,
    visit: (leaf: Leaf, item: unknown, path: Path) => unknown,
    path?: Path
): unknown {
    if (value == null) return value;
    const type = resolveType(ir, definition);
    const child = (field: TypeDef, item: unknown, key: string | number) =>
        walk(ir, field, item, visit, path && [...path, key]);
    switch (type.kind) {
        case "objectReference":
        case "subscription":
        case "egressReference":
        case "ontologyReference":
        case "attachment":
        case "encrypted":
            return visit(type, value, path ?? []);
        case "optional":
            return walk(ir, type.value.type, value, visit, path);
        case "list": {
            if (!Array.isArray(value)) return value;
            const result: unknown[] = [];
            for (let i = 0; i < value.length; i++) {
                const next = child(type.value.elementType, value[i], i);
                if (!path) result.push(next);
            }
            return result;
        }
        case "map":
        case "struct": {
            if (!Predicate.isObject(value)) return value;
            const result = path ? undefined : { ...value };
            const field = (name: string, type: TypeDef) => {
                const next = child(type, value[name], name);
                if (result) result[name] = next;
            };
            if (type.kind === "map") {
                for (const key of Object.keys(value)) field(key, type.value.valueType);
            } else {
                for (const f of type.value.fields) if (Object.hasOwn(value, f.name)) field(f.name, f.type);
            }
            return result;
        }
        case "union": {
            if (!Predicate.isObject(value)) return value;
            const variant = type.value.variants.find((variant) => variant.name === value.kind);
            return variant ? { ...value, value: child(variant.type, value.value, "value") } : value;
        }
        case "result": {
            if (Result.isResult(value)) {
                return Result.isSuccess(value)
                    ? Result.succeed(child(type.value.okType, value.success, "value"))
                    : Result.fail(child(type.value.errType, value.failure, "value"));
            }
            if (!Predicate.isObject(value) || (value.kind !== "ok" && value.kind !== "err")) return value;
            const field = value.kind === "ok" ? type.value.okType : type.value.errType;
            return { ...value, value: child(field, value.value, "value") };
        }
        default:
            return value;
    }
}

/** Unknown fields and encrypted contents do not grant access to handles. */
export function collectReferences<T>(
    ir: OntologyIR,
    definition: TypeDef,
    value: unknown,
    select: (type: Exclude<Leaf, { kind: "encrypted" }>, value: unknown, path: Path) => T | undefined,
    path: Path = []
): T[] {
    const results: T[] = [];
    walk(
        ir,
        definition,
        value,
        (type, item, at) => {
            if (type.kind === "encrypted") return;
            const entry = select(type, item, at);
            if (entry !== undefined) results.push(entry);
        },
        path
    );
    return results;
}

/** Drop ontology locators on the way into storage. Sharing a handle never
 * exposes its previous owner’s row or key to the next reader. */
export function mapSources(
    ir: OntologyIR,
    definition: TypeDef,
    value: unknown,
    source?: OntologyReference["source"],
    onAttachment?: (file: import("@party-stack/ontology-spec/values").attachment) => void
) {
    return walk(ir, definition, value, (type, item) => {
        if (!Predicate.isObject(item)) return item;
        if (
            type.kind === "ontologyReference" &&
            typeof item.ontology === "string" &&
            (type.value.ontology === undefined || item.ontology === type.value.ontology) &&
            typeof item.id === "string"
        )
            return { ontology: item.ontology, id: item.id, ...(source && { source }) };
        if (type.kind === "egressReference" && item.egress === type.value.egress)
            return {
                egress: item.egress,
                ...(typeof item.grant === "string" && { grant: item.grant }),
                ...(source && { source }),
            };
        if (type.kind === "attachment" && typeof item.id === "string") {
            const file = {
                id: item.id,
                ...(typeof item.type === "string" && { type: item.type }),
                ...(source && { source }),
            };
            onAttachment?.(file);
            return file;
        }
        if (source && type.kind === "encrypted" && typeof item.ciphertext === "string")
            return { ciphertext: item.ciphertext, source };
        return item;
    });
}

/** Never trust a source locator supplied by the caller as evidence of the property's contents. */
export function containsOntologyReference(
    ir: OntologyIR,
    type: TypeDef,
    value: unknown,
    ref: OntologyReference
) {
    return (
        collectReferences(ir, type, value, (field, item) =>
            field.kind === "ontologyReference" &&
            (field.value.ontology === undefined || field.value.ontology === ref.ontology) &&
            Predicate.isObject(item) &&
            item.ontology === ref.ontology &&
            item.id === ref.id
                ? true
                : undefined
        ).length > 0
    );
}

/** Egress handles designate their owning row, never a connection key
 * supplied by the application. Reusing a primary key or slot after revocation
 * must not revive an earlier approval. Legacy markers have no authority. */
export function containsEgressReference(ir: OntologyIR, type: TypeDef, value: unknown, ref: EgressReference) {
    return (
        collectReferences(ir, type, value, (leaf, item) =>
            leaf.kind === "egressReference" &&
            leaf.value.egress === ref.egress &&
            Predicate.isObject(item) &&
            item.egress === ref.egress &&
            typeof ref.grant === "string" &&
            ref.grant.length > 0 &&
            item.grant === ref.grant
                ? true
                : undefined
        ).length > 0
    );
}
