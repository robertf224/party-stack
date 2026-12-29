import { immutableDefinition, type OntologyIR } from "@party-stack/ontology-spec";
import { digestBytesSync } from "../blobs/bytes.js";
import { ontologyDefinitionSignature } from "../definition.js";
import { encodeValue } from "../storage/values.js";

// Shallow freezes, mutable leaves and getters cannot prove that computed
// identities will stay valid.
export function frozenData(value: unknown): boolean {
    if (value === null || typeof value !== "object") return typeof value !== "function";
    if (!Object.isFrozen(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
    return Object.keys(value).every((key) => {
        const property = Object.getOwnPropertyDescriptor(value, key);
        return property !== undefined && "value" in property && frozenData(property.value);
    });
}

const revisions = new WeakMap<OntologyIR, string>();
export const fingerprint = (input: unknown) => digestBytesSync(new TextEncoder().encode(encodeValue(input)));
/** Stable across wire encodings and named-field ordering. Includes provider identities. */
export function schemaRevision(ontology: OntologyIR) {
    const known = revisions.get(ontology);
    if (known !== undefined) return known;
    // The storage signature API assumes an installed, immutable definition.
    // The module authoring API also accepts a mutable work in progress.
    const fixed = frozenData(ontology);
    const revision = fingerprint(
        ontologyDefinitionSignature(fixed ? ontology : immutableDefinition(ontology))
    );
    if (fixed) revisions.set(ontology, revision);
    return revision;
}
