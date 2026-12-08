import { Exit, Predicate, Schema } from "effect";
import { compileEffectSchemas } from "../codecs/compiler.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";
import type { ValidationIssue } from "../utils/validation.js";
import type { GenerateRequest } from "./types.js";

type Path = readonly (string | number)[];

/** Kinds a model can't produce, or whose values the engine can't check. */
const ungeneratable = new Set<TypeDef["kind"]>([
    "attachment",
    "encrypted",
    "objectReference",
    "result",
    "unknown",
]);

/** Issues with an output type: kinds a model can't produce, unknown named types, non-string map keys. */
export function checkOutputType(ir: OntologyIR, type: TypeDef, path: Path = ["output"]): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const named = new Map(ir.types.map((definition) => [definition.name, definition.type]));
    const visited = new Set<string>();
    const walk = (type: TypeDef, path: Path): void => {
        if (ungeneratable.has(type.kind)) {
            issues.push({ message: `A model can't produce a value of kind "${type.kind}".`, path });
            return;
        }
        switch (type.kind) {
            case "optional":
                return walk(type.value.type, path);
            case "list":
                return walk(type.value.elementType, [...path, "elementType"]);
            case "map":
                if (type.value.keyType.kind !== "string")
                    issues.push({ message: "Map keys must be strings.", path: [...path, "keyType"] });
                return walk(type.value.valueType, [...path, "valueType"]);
            case "struct":
                for (const field of type.value.fields) walk(field.type, [...path, "fields", field.name]);
                return;
            case "union":
                for (const variant of type.value.variants)
                    walk(variant.type, [...path, "variants", variant.name]);
                return;
            case "ref": {
                const definition = named.get(type.value.name);
                if (!definition) {
                    issues.push({ message: `Unknown type "${type.value.name}".`, path });
                    return;
                }
                if (visited.has(type.value.name)) return;
                visited.add(type.value.name);
                return walk(definition, path);
            }
            default:
                return;
        }
    };
    walk(type, path);
    return issues;
}

/** Issues with a request against the ontology's models: the model, the messages, their parts and
 * the output type. */
export function validateGenerateRequest(ir: OntologyIR, request: GenerateRequest): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const model = ir.models?.find((candidate) => candidate.name === request.model);
    if (!model) issues.push({ message: `Unknown model "${request.model}".`, path: ["model"] });
    if (!request.messages.length)
        issues.push({ message: "A request needs at least one message.", path: ["messages"] });
    else if (request.messages[0]!.role !== "user")
        issues.push({ message: "The first message must be the user's.", path: ["messages", 0, "role"] });
    const mediaTypes = new Set<string>(model?.inputMediaTypes ?? []);
    for (const [index, message] of request.messages.entries()) {
        if (!message.content.length)
            issues.push({
                message: "A message needs at least one part.",
                path: ["messages", index, "content"],
            });
        for (const [part, content] of message.content.entries()) {
            if (content.kind !== "attachment") continue;
            const path = ["messages", index, "content", part];
            if (model && !mediaTypes.size)
                issues.push({ message: `Model "${model.name}" takes no attachments.`, path });
            else if (
                model &&
                content.attachment.type !== undefined &&
                !mediaTypes.has(content.attachment.type)
            )
                issues.push({
                    message: `Model "${model.name}" doesn't take ${content.attachment.type}.`,
                    path,
                });
        }
    }
    if (request.output) issues.push(...checkOutputType(ir, request.output));
    if (
        request.maxOutputTokens !== undefined &&
        (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0)
    )
        issues.push({ message: "maxOutputTokens must be a positive integer.", path: ["maxOutputTokens"] });
    return issues;
}

/** Parses a completion as JSON, tolerating one code fence around it. */
export function parseOutputText(
    text: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
    const trimmed = text.trim();
    const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```$/.exec(trimmed);
    try {
        return { ok: true, value: JSON.parse(fenced ? fenced[1]! : trimmed) };
    } catch {
        return { ok: false };
    }
}

export type DecodedOutput =
    | { readonly ok: true; readonly value: unknown; readonly issues: readonly ValidationIssue[] }
    | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

type Decoded = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
const failed: Decoded = { ok: false };

const leafMessage = (type: TypeDef): string => {
    switch (type.kind) {
        case "string":
            return type.value.constraint?.kind === "enum"
                ? "Not one of the allowed values."
                : type.value.constraint?.kind === "regex"
                  ? "Doesn't match the required pattern."
                  : "Expected text.";
        case "boolean":
            return "Expected true or false.";
        case "integer":
            return "Expected a whole number.";
        case "float":
        case "double":
            return "Expected a number.";
        case "date":
            return "Expected an ISO date (YYYY-MM-DD).";
        case "timestamp":
            return "Expected an ISO timestamp with an offset.";
        case "geopoint":
            return "Expected { lat, lon }.";
        default:
            return "Invalid value.";
    }
};

/**
 * Decodes a model's JSON against an output type, keeping what it can:
 *
 * - an invalid value under an `optional` becomes absent, with an issue at its path;
 * - an invalid list element or map value invalidates the whole list or map;
 * - an invalid value at a required position invalidates its parent, up to the nearest `optional`;
 * - struct fields the type doesn't declare are dropped, each with an issue.
 *
 * Leaves decode through the same codecs that check function returns, so enum and regex
 * constraints hold, and dates and timestamps become Temporal values. When the root is invalid the
 * result is not ok, with every issue found.
 */
export function decodeOutput(ir: OntologyIR, type: TypeDef, value: unknown): DecodedOutput {
    const issues: ValidationIssue[] = [];
    const codecs = compileEffectSchemas(ir);
    const named = new Map(ir.types.map((definition) => [definition.name, definition.type]));
    const decoders = new Map<TypeDef, (input: unknown) => Exit.Exit<unknown, unknown>>();
    const fail = (message: string, path: Path, code: string): Decoded => {
        issues.push({ message, path, code });
        return failed;
    };
    const leaf = (type: TypeDef, input: unknown, path: Path): Decoded => {
        let decode = decoders.get(type);
        if (!decode) {
            decode = Schema.decodeUnknownExit(Schema.toCodecJson(codecs.typeSchema(type)));
            decoders.set(type, decode);
        }
        const exit = decode(input);
        return Exit.isSuccess(exit)
            ? { ok: true, value: exit.value }
            : fail(leafMessage(type), path, "invalid");
    };
    const walk = (type: TypeDef, input: unknown, path: Path): Decoded => {
        switch (type.kind) {
            case "optional": {
                if (input === undefined || input === null) return { ok: true, value: undefined };
                const inner = walk(type.value.type, input, path);
                return inner.ok ? inner : { ok: true, value: undefined };
            }
            case "ref": {
                const definition = named.get(type.value.name);
                return definition
                    ? walk(definition, input, path)
                    : fail(`Unknown type "${type.value.name}".`, path, "invalid");
            }
            case "struct": {
                if (!Predicate.isObject(input)) return fail("Expected an object.", path, "invalid");
                const declared = new Set(type.value.fields.map((field) => field.name));
                for (const key of Object.keys(input))
                    if (!declared.has(key))
                        issues.push({
                            message: "Not a declared field.",
                            path: [...path, key],
                            code: "undeclared",
                        });
                const result: Record<string, unknown> = {};
                let ok = true;
                for (const field of type.value.fields) {
                    const fieldValue = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
                    const fieldPath = [...path, field.name];
                    if (field.type.kind !== "optional" && (fieldValue === undefined || fieldValue === null)) {
                        fail("Required.", fieldPath, "required");
                        ok = false;
                        continue;
                    }
                    const decoded = walk(field.type, fieldValue, fieldPath);
                    if (!decoded.ok) ok = false;
                    else if (decoded.value !== undefined) result[field.name] = decoded.value;
                }
                return ok ? { ok: true, value: result } : failed;
            }
            case "list": {
                if (!Array.isArray(input)) return fail("Expected a list.", path, "invalid");
                const elements = input.map((element, index) =>
                    walk(type.value.elementType, element, [...path, index])
                );
                return elements.every((element) => element.ok)
                    ? { ok: true, value: elements.map((element) => (element.ok ? element.value : undefined)) }
                    : failed;
            }
            case "map": {
                if (!Predicate.isObject(input)) return fail("Expected an object.", path, "invalid");
                const result: Record<string, unknown> = {};
                let ok = true;
                for (const [key, entry] of Object.entries(input)) {
                    const decodedKey = leaf(type.value.keyType, key, [...path, key]);
                    const decoded = walk(type.value.valueType, entry, [...path, key]);
                    if (!decodedKey.ok || !decoded.ok) ok = false;
                    else result[key] = decoded.value;
                }
                return ok ? { ok: true, value: result } : failed;
            }
            case "union": {
                if (!Predicate.isObject(input) || !Predicate.isString(input.kind))
                    return fail("Expected { kind, value }.", path, "invalid");
                const variant = type.value.variants.find((candidate) => candidate.name === input.kind);
                if (!variant) return fail("Not one of the allowed kinds.", [...path, "kind"], "invalid");
                const decoded = walk(variant.type, input.value, [...path, "value"]);
                return decoded.ok
                    ? { ok: true, value: { kind: variant.name, value: decoded.value } }
                    : failed;
            }
            case "string":
            case "boolean":
            case "integer":
            case "float":
            case "double":
            case "date":
            case "timestamp":
            case "geopoint":
                return leaf(type, input, path);
            default:
                return fail(`A model can't produce a value of kind "${type.kind}".`, path, "invalid");
        }
    };
    const root = walk(type, value, []);
    return root.ok ? { ok: true, value: root.value, issues } : { ok: false, issues };
}
