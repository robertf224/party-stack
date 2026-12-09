import { pascalCase } from "change-case";
import { CodeBlockWriter, Project, Writers, type WriterFunction } from "ts-morph";
import { ImageMediaTypeOptions } from "../ir/generated/constants.js";
import { unwrapType } from "../utils/types.js";
import { buildJsDocs } from "./utils/buildJsDocs.js";
import type {
    OntologyIR,
    ObjectTypeDef,
    StructTypeDef,
    TypeDef,
    UnionTypeDef,
} from "../ir/generated/types.js";

function withWriter(fn: WriterFunction): string {
    const writer = new CodeBlockWriter();
    fn(writer);
    return writer.toString();
}

function union(options: string[]): string {
    if (options.length === 0) {
        return "never";
    }
    if (options.length === 1) {
        return options[0]!;
    }
    return withWriter(Writers.unionType(options[0]!, options[1]!, ...options.slice(2)));
}

function renderPropertyName(name: string): string {
    return /^[$A-Z_][0-9A-Z_$]*$/i.test(name) ? name : JSON.stringify(name);
}

export interface GenerateTypeDefinitionsOpts {
    valuesImportPath?: string;
    objectTypes?: ReadonlyMap<string, ObjectTypeDef>;
}

interface GenerateTypeContext {
    objectTypes?: ReadonlyMap<string, ObjectTypeDef>;
    types?: ReadonlyMap<string, TypeDef>;
    attachmentInputs?: boolean;
}

function hasAttachments(
    type: TypeDef,
    types: ReadonlyMap<string, TypeDef>,
    seen = new Set<string>()
): boolean {
    switch (type.kind) {
        case "attachment":
            return true;
        case "ref": {
            if (seen.has(type.value.name)) return false;
            const next = types.get(type.value.name);
            return next ? hasAttachments(next, types, new Set([...seen, type.value.name])) : false;
        }
        case "optional":
            return hasAttachments(type.value.type, types, seen);
        case "list":
            return hasAttachments(type.value.elementType, types, seen);
        case "map":
            return hasAttachments(type.value.valueType, types, seen);
        case "struct":
            return type.value.fields.some((field) => hasAttachments(field.type, types, seen));
        case "union":
            return type.value.variants.some((variant) => hasAttachments(variant.type, types, seen));
        case "result":
            return (
                hasAttachments(type.value.okType, types, seen) ||
                hasAttachments(type.value.errType, types, seen)
            );
        default:
            return false;
    }
}

export function generateForTypeDef(type: TypeDef, ctx: GenerateTypeContext = {}): string {
    switch (type.kind) {
        case "string": {
            if (type.value.constraint?.kind === "enum") {
                const options = type.value.constraint.value.options;
                return union(options.map((option) => JSON.stringify(option.value)));
            }
            return "string";
        }

        case "boolean":
            return "boolean";

        case "integer":
            return "v.integer";

        case "float":
            return "v.float";

        case "double":
            return "v.double";

        case "date":
            return "v.date";

        case "timestamp":
            return "v.timestamp";

        case "geopoint":
            return "v.geopoint";

        case "attachment": {
            const content = type.value.constraint?.content;
            const mediaTypes = content?.kind === "image" ? content.value.mediaTypes : undefined;
            const handle =
                content?.kind !== "image"
                    ? "v.attachment"
                    : mediaTypes
                      ? `v.attachment<${union(mediaTypes.map((mediaType) => JSON.stringify(mediaType)))}>`
                      : `v.attachment<${union(
                            ImageMediaTypeOptions.map((option) => JSON.stringify(option.value))
                        )}>`;
            return ctx.attachmentInputs ? union([handle, "Blob"]) : handle;
        }

        case "objectReference": {
            const objectType = ctx.objectTypes?.get(type.value.objectType);
            if (!objectType) {
                throw new Error(
                    `Cannot generate object reference type for unknown object type "${type.value.objectType}".`
                );
            }
            const primaryKey = objectType?.properties.find(
                (property) => property.name === objectType.primaryKey
            );
            if (!primaryKey) {
                throw new Error(
                    `Cannot generate object reference type for "${type.value.objectType}" because primary key "${objectType.primaryKey}" is not a property.`
                );
            }
            return generateForTypeDef(primaryKey.type, ctx);
        }

        case "unknown":
            return "unknown";

        case "list":
            return `Array<${generateForTypeDef(type.value.elementType, ctx)}>`;

        case "map":
            return `Record<string, ${generateForTypeDef(type.value.valueType, ctx)}>`;

        case "struct":
            return generateForStructTypeDef(type.value, ctx);

        case "union":
            return generateForUnionTypeDef(type.value, ctx);

        case "optional":
            return union([generateForTypeDef(type.value.type, ctx), "undefined"]);

        case "result":
            return `v.Result<${generateForTypeDef(type.value.okType, ctx)}, ${generateForTypeDef(type.value.errType, ctx)}>`;

        case "encrypted":
            return `v.Encrypted<${generateForTypeDef(type.value.type, { ...ctx, attachmentInputs: false })}>`;

        case "ref":
            return ctx.attachmentInputs && ctx.types && hasAttachments(type, ctx.types)
                ? `${type.value.name}Input`
                : type.value.name;
    }
}

function generateForStructTypeDef(type: StructTypeDef, ctx: GenerateTypeContext): string {
    if (type.fields.length === 0) {
        return "Record<never, never>";
    }

    return withWriter(
        Writers.objectType({
            properties: type.fields.map((field) => {
                const { type: fieldType, isOptional } = unwrapType(field.type);
                return {
                    name: renderPropertyName(field.name),
                    type: generateForTypeDef(fieldType, ctx),
                    hasQuestionToken: isOptional,
                    docs: buildJsDocs({ description: field.description, deprecated: field.deprecated }),
                };
            }),
        })
    );
}

function generateForUnionTypeDef(type: UnionTypeDef, ctx: GenerateTypeContext): string {
    const innerType = withWriter(
        Writers.objectType({
            properties: type.variants.map((variant) => ({
                name: renderPropertyName(variant.name),
                type: generateForTypeDef(variant.type, ctx),
            })),
        })
    );
    return `v.Union<${innerType}>`;
}

function collectTypeDefinitions(ir: OntologyIR): Pick<OntologyIR, "types"> {
    return {
        types: [
            ...ir.types,
            ...ir.objectTypes.map((objectType) => ({
                name: objectType.name,
                description: objectType.description,
                deprecated: objectType.deprecated,
                type: {
                    kind: "struct" as const,
                    value: {
                        fields: objectType.properties,
                    },
                },
            })),
        ],
    };
}

export function generateTypeDefinitions(
    schema: Pick<OntologyIR, "types">,
    opts: GenerateTypeDefinitionsOpts = {}
): string {
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("types.ts", "");

    sourceFile.addImportDeclaration({
        moduleSpecifier: opts.valuesImportPath ?? "@party-stack/ontology-spec/values",
        namespaceImport: "v",
    });

    for (const type of schema.types) {
        sourceFile.addTypeAlias({
            name: type.name,
            isExported: true,
            type: generateForTypeDef(type.type, { objectTypes: opts.objectTypes }),
            docs: buildJsDocs({ description: type.description, deprecated: type.deprecated }),
        });
    }

    const typeAliases = sourceFile.getTypeAliases();
    for (const alias of typeAliases.slice(0, -1)) {
        alias.appendWhitespace("\n");
    }

    return sourceFile.getFullText().trim();
}

export interface GenerateTypesOpts {
    outputTypeName?: string;
    valuesImportPath?: string;
}

/**
 * Each object type's links by name, with the type they lead to and how many rows they reach.
 * The source side holds the foreign key, so following a link from it reaches one row. Names that
 * are ambiguous on a type are left out, as `resolveRelatedLink` would reject them.
 */
function linksByObjectType(
    ir: OntologyIR
): [string, [string, { objectType: string; cardinality: "one" | "many" }][]][] {
    const known = new Set(ir.objectTypes.map((objectType) => objectType.name));
    const byType = new Map<string, Map<string, { objectType: string; cardinality: "one" | "many" } | null>>();
    const add = (from: string, name: string, objectType: string, cardinality: "one" | "many") => {
        if (!known.has(from) || !known.has(objectType)) return;
        const named = byType.get(from) ?? new Map();
        byType.set(from, named);
        named.set(name, named.has(name) ? null : { objectType, cardinality });
    };
    for (const link of ir.linkTypes) {
        add(link.source.objectType, link.target.name, link.target.objectType, "one");
        add(link.target.objectType, link.source.name, link.source.objectType, link.cardinality);
    }
    return [...byType]
        .map(
            ([objectType, named]) =>
                [
                    objectType,
                    [...named].filter(
                        (entry): entry is [string, { objectType: string; cardinality: "one" | "many" }] =>
                            entry[1] !== null
                    ),
                ] as [string, [string, { objectType: string; cardinality: "one" | "many" }][]]
        )
        .filter(([, named]) => named.length > 0);
}

function addOntologyAggregateType(
    sourceFile: import("ts-morph").SourceFile,
    ir: OntologyIR,
    outputTypeName: string
): void {
    const properties = [
        {
            name: "context",
            type: `${outputTypeName}Context`,
        },
        {
            name: "objectTypes",
            type:
                ir.objectTypes.length === 0
                    ? "Record<never, never>"
                    : Writers.objectType({
                          properties: ir.objectTypes.map((objectType) => ({
                              name: renderPropertyName(objectType.name),
                              type: objectType.name,
                          })),
                      }),
        },
    ];

    const links = linksByObjectType(ir);
    properties.push({
        name: "links",
        type:
            links.length === 0
                ? "Record<never, never>"
                : Writers.objectType({
                      properties: links.map(([objectType, named]) => ({
                          name: renderPropertyName(objectType),
                          type: Writers.objectType({
                              properties: named.map(([name, target]) => ({
                                  name: renderPropertyName(name),
                                  type: `{ objectType: ${JSON.stringify(target.objectType)}; cardinality: ${JSON.stringify(target.cardinality)} }`,
                              })),
                          }),
                      })),
                  }),
    });

    properties.push({
        name: "actionTypes",
        type:
            ir.actionTypes.length === 0
                ? "Record<never, never>"
                : Writers.objectType({
                      properties: ir.actionTypes.map((action) => ({
                          name: renderPropertyName(action.name),
                          type: Writers.objectType({
                              properties: [
                                  {
                                      name: "parameters",
                                      type: `${pascalCase(action.name)}Parameters`,
                                  },
                                  ...(action.parameters.some((parameter) =>
                                      hasAttachments(
                                          parameter.type,
                                          new Map(ir.types.map((type) => [type.name, type.type]))
                                      )
                                  )
                                      ? [
                                            {
                                                name: "inputParameters",
                                                type: `${pascalCase(action.name)}Input`,
                                            },
                                        ]
                                      : []),
                                  {
                                      name: "returnType",
                                      type: action.returnType ? `${pascalCase(action.name)}Return` : "void",
                                  },
                              ],
                          }),
                      })),
                  }),
    });

    properties.push({
        name: "functions",
        type:
            ir.functions.length === 0
                ? "Record<never, never>"
                : Writers.objectType({
                      properties: ir.functions.map((fn) => ({
                          name: renderPropertyName(fn.name),
                          type: Writers.objectType({
                              properties: [
                                  {
                                      name: "parameters",
                                      type: `${pascalCase(fn.name)}Parameters`,
                                  },
                                  {
                                      name: "returnType",
                                      type: `${pascalCase(fn.name)}Return`,
                                  },
                                  ...(fn.returnTypeArgument === undefined
                                      ? []
                                      : [
                                            {
                                                name: "returnTypeArgument",
                                                type: JSON.stringify(fn.returnTypeArgument),
                                            },
                                        ]),
                              ],
                          }),
                      })),
                  }),
    });

    sourceFile.addTypeAlias({
        name: outputTypeName,
        isExported: true,
        type: Writers.objectType({ properties }),
    });
}

function addOntologyContextType(
    sourceFile: import("ts-morph").SourceFile,
    ir: OntologyIR,
    outputTypeName: string
): void {
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    sourceFile.addTypeAlias({
        name: `${outputTypeName}Context`,
        isExported: true,
        type: ir.context?.type
            ? `${generateForTypeDef(ir.context?.type, {
                  objectTypes,
              })} & Record<string, unknown>`
            : "Record<string, unknown>",
    });
}

function addActionParameterTypes(sourceFile: import("ts-morph").SourceFile, ir: OntologyIR): void {
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    const types = new Map(ir.types.map((type) => [type.name, type.type]));
    for (const actionType of ir.actionTypes) {
        if (actionType.returnType)
            sourceFile.addTypeAlias({
                name: `${pascalCase(actionType.name)}Return`,
                isExported: true,
                type: generateForTypeDef(actionType.returnType, { objectTypes }),
            });
        sourceFile.addTypeAlias({
            name: `${pascalCase(actionType.name)}Parameters`,
            isExported: true,
            type: withWriter(
                Writers.objectType({
                    properties: actionType.parameters.map((parameter) => {
                        const parameterType = parameter.type;
                        const isOptional = parameterType.kind === "optional";
                        const type = isOptional ? parameterType.value.type : parameterType;
                        const renderedType = generateForTypeDef(type, { objectTypes });
                        return {
                            name: renderPropertyName(parameter.name),
                            type: isOptional ? union([renderedType, "null"]) : renderedType,
                            hasQuestionToken: isOptional || parameter.defaultValue !== undefined,
                        };
                    }),
                })
            ),
        });
        if (actionType.parameters.some((parameter) => hasAttachments(parameter.type, types)))
            sourceFile.addTypeAlias({
                name: `${pascalCase(actionType.name)}Input`,
                isExported: true,
                type: withWriter(
                    Writers.objectType({
                        properties: actionType.parameters.map((parameter) => {
                            const optional = parameter.type.kind === "optional";
                            const type =
                                parameter.type.kind === "optional"
                                    ? parameter.type.value.type
                                    : parameter.type;
                            const value = generateForTypeDef(type, {
                                objectTypes,
                                types,
                                attachmentInputs: true,
                            });
                            return {
                                name: renderPropertyName(parameter.name),
                                type: optional ? union([value, "null"]) : value,
                                hasQuestionToken: optional || parameter.defaultValue !== undefined,
                            };
                        }),
                    })
                ),
            });
    }
}

function addFunctionParameterTypes(sourceFile: import("ts-morph").SourceFile, ir: OntologyIR): void {
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    for (const fn of ir.functions) {
        sourceFile.addTypeAlias({
            name: `${pascalCase(fn.name)}Parameters`,
            isExported: true,
            type: withWriter(
                Writers.objectType({
                    properties: fn.parameters.map((parameter) => {
                        const parameterType = parameter.type;
                        const isOptional = parameterType.kind === "optional";
                        const type = isOptional ? parameterType.value.type : parameterType;
                        const renderedType = generateForTypeDef(type, { objectTypes });
                        return {
                            name: renderPropertyName(parameter.name),
                            type: isOptional ? union([renderedType, "undefined"]) : renderedType,
                            hasQuestionToken: isOptional,
                        };
                    }),
                })
            ),
        });
        sourceFile.addTypeAlias({
            name: `${pascalCase(fn.name)}Return`,
            isExported: true,
            type: generateForTypeDef(fn.returnType, { objectTypes }),
            docs: buildJsDocs({
                description: fn.description,
                deprecated: fn.deprecated,
            }),
        });
    }
}

export function generateTypes(ir: OntologyIR, opts: GenerateTypesOpts = {}): string {
    const outputTypeName = opts.outputTypeName ?? "GeneratedOntology";
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    const typeDefinitions = generateTypeDefinitions(collectTypeDefinitions(ir), {
        objectTypes,
        valuesImportPath: opts.valuesImportPath,
    });
    const project = new Project({ useInMemoryFileSystem: true });
    const aggregateFile = project.createSourceFile("ontology-aggregate.ts", "");
    const types = new Map(ir.types.map((type) => [type.name, type.type]));
    for (const type of ir.types)
        if (hasAttachments(type.type, types))
            aggregateFile.addTypeAlias({
                name: `${type.name}Input`,
                isExported: true,
                type: generateForTypeDef(type.type, { objectTypes, types, attachmentInputs: true }),
            });
    addOntologyContextType(aggregateFile, ir, outputTypeName);
    addActionParameterTypes(aggregateFile, ir);
    addFunctionParameterTypes(aggregateFile, ir);
    addOntologyAggregateType(aggregateFile, ir, outputTypeName);
    return `${typeDefinitions}\n\n${aggregateFile.getFullText().trim()}`.trim();
}
