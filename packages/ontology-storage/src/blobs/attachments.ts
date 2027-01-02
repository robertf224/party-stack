import { compileCheck } from "@party-stack/ontology-spec";
import { Predicate } from "effect";
import { collectReferences } from "../ontology/references.js";
import type { BlobMetadata } from "./model.js";
import type { AttachmentTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";

export interface AttachmentReference {
    readonly attachment: attachment;
    readonly target: AttachmentTypeDef;
}

/** Follow declared value structure only; references and encrypted values remain opaque. */
export function collectAttachments(
    ir: OntologyIR,
    definition: TypeDef,
    value: unknown
): AttachmentReference[] {
    return collectReferences(ir, definition, value, (type, item) =>
        type.kind === "attachment" && Predicate.isObject(item) && typeof item.id === "string"
            ? { attachment: item as attachment, target: type.value }
            : undefined
    );
}

export function collectActionAttachments(
    ir: OntologyIR,
    name: string,
    parameters: Record<string, unknown>
): AttachmentReference[] {
    const action = ir.actionTypes.find((action) => action.name === name);
    if (!action) throw new TypeError("Unknown action type.");
    const entries = action.parameters.flatMap((parameter) =>
        collectAttachments(ir, parameter.type, parameters[parameter.name])
    );
    return [...new Map(entries.map((entry) => [entry.attachment.id, entry])).values()];
}

/** Object rows and action parameters share the same schema-directed attachment discovery. */
export function objectAttachmentPositions(
    ir: OntologyIR,
    name: string,
    value: Record<string, unknown>
): AttachmentReference[] {
    const object = ir.objectTypes.find((object) => object.name === name);
    if (!object) throw new TypeError("Unknown object type.");
    return object.properties.flatMap((property) =>
        collectAttachments(ir, property.type, value[property.name])
    );
}
export function collectObjectAttachments(
    ir: OntologyIR,
    name: string,
    value: Record<string, unknown>
): AttachmentReference[] {
    const entries = objectAttachmentPositions(ir, name, value);
    return [...new Map(entries.map((entry) => [entry.attachment.id, entry])).values()];
}

const compilePredicates = (target: AttachmentTypeDef) =>
    (target.checks ?? []).map((check) => ({ check, ...compileCheck(check, true) }));
const predicates = new WeakMap<AttachmentTypeDef, ReturnType<typeof compilePredicates>>();
function predicatesFor(target: AttachmentTypeDef) {
    let rules = predicates.get(target);
    if (!rules) predicates.set(target, (rules = compilePredicates(target)));
    return rules;
}

export function attachmentCheckFields(target: AttachmentTypeDef) {
    const fields = new Set<keyof BlobMetadata>();
    for (const { inputs } of predicatesFor(target))
        for (const key of inputs)
            if (key === "width" || key === "height") fields.add("dimensions");
            else if (key === "size" || key === "type" || key === "name") fields.add(key);
    return [...fields];
}
/** Stream headers are a preflight only. Persisted metadata is checked against
 * every position of a handle before the authoritative write commits. */
export function attachmentConstraintFailure(
    source: BlobMetadata,
    target?: AttachmentTypeDef,
    preflight = false
): string | undefined {
    if (!target?.checks?.length) return;
    const rules = predicatesFor(target);
    const values: Record<string, unknown> = {
        size: source.size,
        type: source.type,
        name: source.name ?? undefined,
        width: source.dimensions?.width,
        height: source.dimensions?.height,
    };
    for (const { inputs, passes, check } of rules) {
        if (preflight && [...inputs].some((field) => values[field] === undefined)) continue;
        if (passes(values)) continue;
        if (check.message) return check.message;
        if (inputs.size === 1 && inputs.has("size"))
            return `Attachment size ${source.size ?? "(unknown)"} is outside the allowed range.`;
        if (inputs.size === 1 && inputs.has("type"))
            return `Attachment media type "${source.type || "(empty)"}" is not allowed by the target.`;
        return "Attachment metadata does not satisfy a check.";
    }
}
