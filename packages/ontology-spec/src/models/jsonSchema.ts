import type { FieldDef, OntologyIR, TypeDef } from "../ir/generated/types.js";

export type JsonSchema = { readonly [keyword: string]: unknown };

export interface ToJsonSchemaOptions {
    /**
     * `"default"`: plain JSON Schema, for instructions in a prompt.
     * `"strict"`: the subset strict schema modes accept. Every property is listed as required,
     * optional values are nullable, no additional properties are allowed, and maps are rejected.
     */
    readonly dialect?: "default" | "strict";
}

/**
 * Describes an output type to a model as JSON Schema: field descriptions, and enum options with
 * their labels, so a model can match a written answer to an option's value. Named types are
 * inlined, or put under `$defs` when they recurse.
 *
 * Throws for kinds a model can't produce; check the type with `checkOutputType` first.
 */
export function toJsonSchema(ir: OntologyIR, type: TypeDef, options: ToJsonSchemaOptions = {}): JsonSchema {
    const strict = options.dialect === "strict";
    const named = new Map(ir.types.map((definition) => [definition.name, definition]));
    const recursive = new Set<string>();
    const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });
    const described = (schema: JsonSchema, field: Pick<FieldDef, "name" | "displayName" | "description">) => {
        const title = field.displayName && field.displayName !== field.name ? field.displayName : undefined;
        const description = [schema.description, field.description].filter(Boolean).join(" ") || undefined;
        return { ...schema, ...(title && { title }), ...(description && { description }) };
    };
    const render = (type: TypeDef, expanding: readonly string[]): JsonSchema => {
        switch (type.kind) {
            case "string": {
                const constraint = type.value.constraint;
                if (constraint?.kind === "enum") {
                    const options = constraint.value.options;
                    const labelled = options.filter(
                        (option) => option.label && option.label !== option.value
                    );
                    return {
                        type: "string",
                        enum: options.map((option) => option.value),
                        ...(labelled.length && {
                            description: `Labels: ${labelled
                                .map(
                                    (option) =>
                                        `${JSON.stringify(option.value)} is ${JSON.stringify(option.label)}`
                                )
                                .join("; ")}.`,
                        }),
                    };
                }
                if (constraint?.kind === "regex") return { type: "string", pattern: constraint.value.regex };
                return { type: "string" };
            }
            case "boolean":
                return { type: "boolean" };
            case "integer":
                return { type: "integer" };
            case "float":
            case "double":
                return { type: "number" };
            case "date":
                return { type: "string", format: "date", description: "An ISO date, YYYY-MM-DD." };
            case "timestamp":
                return {
                    type: "string",
                    format: "date-time",
                    description: "An ISO timestamp with an offset, such as 2026-01-31T09:30:00Z.",
                };
            case "geopoint":
                return {
                    type: "object",
                    properties: { lat: { type: "number" }, lon: { type: "number" } },
                    required: ["lat", "lon"],
                    additionalProperties: false,
                };
            case "optional":
                return nullable(render(type.value.type, expanding));
            case "list":
                return { type: "array", items: render(type.value.elementType, expanding) };
            case "map": {
                if (strict) throw new TypeError("A strict schema can't describe a map.");
                const keys = render(type.value.keyType, expanding);
                return {
                    type: "object",
                    ...(keys.enum !== undefined || keys.pattern !== undefined ? { propertyNames: keys } : {}),
                    additionalProperties: render(type.value.valueType, expanding),
                };
            }
            case "struct": {
                const properties: Record<string, JsonSchema> = {};
                const required: string[] = [];
                for (const field of type.value.fields) {
                    const fieldType = field.type;
                    const optional = fieldType.kind === "optional";
                    const base = render(
                        fieldType.kind === "optional" ? fieldType.value.type : fieldType,
                        expanding
                    );
                    properties[field.name] = described(optional && strict ? nullable(base) : base, field);
                    if (!optional || strict) required.push(field.name);
                }
                return { type: "object", properties, required, additionalProperties: false };
            }
            case "union":
                return {
                    anyOf: type.value.variants.map((variant) => ({
                        type: "object",
                        properties: {
                            kind: { type: "string", enum: [variant.name] },
                            value: render(variant.type, expanding),
                        },
                        required: ["kind", "value"],
                        additionalProperties: false,
                    })),
                };
            case "ref": {
                const name = type.value.name;
                const definition = named.get(name);
                if (!definition) throw new TypeError(`Unknown type "${name}".`);
                if (expanding.includes(name)) {
                    recursive.add(name);
                    return { $ref: `#/$defs/${name}` };
                }
                const schema = render(definition.type, [...expanding, name]);
                return definition.description
                    ? {
                          ...schema,
                          description: [definition.description, schema.description].filter(Boolean).join(" "),
                      }
                    : schema;
            }
            default:
                throw new TypeError(`A model can't produce a value of kind "${type.kind}".`);
        }
    };
    const root = render(type, []);
    if (!recursive.size) return root;
    const definitions: Record<string, JsonSchema> = {};
    const pending = [...recursive];
    while (pending.length) {
        const name = pending.pop()!;
        if (definitions[name]) continue;
        const before = new Set(recursive);
        definitions[name] = render(named.get(name)!.type, [name]);
        for (const added of recursive) if (!before.has(added)) pending.push(added);
    }
    return { ...root, $defs: definitions };
}
