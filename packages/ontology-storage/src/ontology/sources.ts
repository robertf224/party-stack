import { cloneDefinition } from "@party-stack/ontology-spec";
import { metaOntology } from "@party-stack/ontology-spec/meta";
import { Predicate } from "effect";
import { mapSources } from "./references.js";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";

// The built-in metadata schema describes handles but contains none itself.
// Fall back to the normal walk if a future schema includes handles.
let plainMetadata: boolean | undefined;
function containsHandle(node: unknown): boolean {
    return (
        Predicate.isObjectOrArray(node) &&
        (("kind" in node &&
            (node.kind === "attachment" ||
                node.kind === "encrypted" ||
                node.kind === "ontologyReference" ||
                node.kind === "egressReference")) ||
            Object.values(node).some(containsHandle))
    );
}

// Detach metadata without resolving the recursive definition schema for every
// property. Keep special literal values (e.g. Temporal defaults) intact.
function copyMetadata(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(copyMetadata);
    if (!Predicate.isObject(value) || Object.getPrototypeOf(value) !== Object.prototype)
        return cloneDefinition(value);
    const copy: Record<string, unknown> = { ...value };
    for (const key of Object.keys(copy)) {
        const child = copy[key];
        if (Predicate.isObjectOrArray(child)) copy[key] = copyMetadata(child);
    }
    return copy;
}

/** Sources locate the owning property; the server still authorizes and re-finds
 * the handle there. Copy declared containers so shared handles cannot overwrite
 * another row/property's locator or mutate the underlying storage snapshot.
 * Encrypted contents remain opaque and private device metadata is omitted.
 */
export function withObjectSources(opts: {
    ir: OntologyIR;
    objectType: ObjectTypeDef;
    object: Record<string, unknown>;
    key?: string | number;
    onAttachment?: Parameters<typeof mapSources>[4];
}): Record<string, unknown> {
    const primaryKey = opts.key ?? opts.object[opts.objectType.primaryKey];
    if (typeof primaryKey !== "string" && typeof primaryKey !== "number") return opts.object;
    if (
        opts.ir === metaOntology &&
        metaOntology.objectTypes.includes(opts.objectType) &&
        (plainMetadata ??= !containsHandle(metaOntology))
    )
        return copyMetadata(opts.object) as Record<string, unknown>;
    return {
        ...opts.object,
        ...Object.fromEntries(
            opts.objectType.properties
                .filter((property) => Object.hasOwn(opts.object, property.name))
                .map((property) => [
                    property.name,
                    mapSources(
                        opts.ir,
                        property.type,
                        opts.object[property.name],
                        {
                            objectType: opts.objectType.name,
                            primaryKey,
                            property: property.name,
                        },
                        opts.onAttachment
                    ),
                ])
        ),
    };
}
