import { ImageMediaTypeOptions } from "@party-stack/ontology-spec/constants";
import { Predicate } from "effect";
import { collectReferences } from "../ontology/references.js";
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
export function collectObjectAttachments(
    ir: OntologyIR,
    name: string,
    value: Record<string, unknown>
): AttachmentReference[] {
    const object = ir.objectTypes.find((object) => object.name === name);
    if (!object) throw new TypeError("Unknown object type.");
    const entries = object.properties.flatMap((property) =>
        collectAttachments(ir, property.type, value[property.name])
    );
    return [...new Map(entries.map((entry) => [entry.attachment.id, entry])).values()];
}

export const attachmentSizeInRange = (size: number, range: { min?: number; max?: number }) =>
    (range.min === undefined || size >= range.min) && (range.max === undefined || size <= range.max);

export function attachmentConstraintFailure(
    source: { readonly size?: number; readonly type: string },
    target?: AttachmentTypeDef
): string | undefined {
    const constraint = target?.constraint;
    if (constraint?.size && source.size !== undefined && !attachmentSizeInRange(source.size, constraint.size))
        return `Attachment size ${source.size} is outside the allowed range.`;
    const content = constraint?.content;
    if (
        content?.kind === "image" &&
        !(content.value.mediaTypes ?? ImageMediaTypeOptions.map((option) => option.value)).some(
            (mediaType) => mediaType === source.type
        )
    )
        return `Attachment media type "${source.type || "(empty)"}" is not allowed by the target.`;
}
