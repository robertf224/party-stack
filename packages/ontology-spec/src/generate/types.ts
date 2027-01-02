import {
    CodeBlockWriter,
    Project,
    Writers,
    type WriterFunction,
    type OptionalKind,
    type TypeAliasDeclarationStructure,
} from "ts-morph";
import { allowedValues } from "../ir/choices.js";
import { ImageMediaTypeOptions } from "../ir/generated/constants.js";
import { actionReadProperties } from "../query/visibility.js";
import { callerType } from "../utils/context.js";
import { hasAttachments, unwrapType } from "../utils/types.js";
import { buildJsDocs } from "./utils/buildJsDocs.js";
import { checkTypeName, modelNames, renderPropertyName, type ModelNames } from "./utils/modelNames.js";
import type {
    OntologyIR,
    ActionTypeDef,
    FunctionDef,
    ObjectTypeDef,
    StructTypeDef,
    TypeDef,
    UnionTypeDef,
} from "../ir/generated/types.js";

type Alias = OptionalKind<TypeAliasDeclarationStructure>;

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

export interface GenerateTypeDefinitionsOpts {
    valuesImportPath?: string;
    objectTypes?: ReadonlyMap<string, ObjectTypeDef>;
}

type InputAliases = ReadonlyMap<string | ActionTypeDef | FunctionDef, string>;

interface GenerateTypeContext {
    objectTypes?: ReadonlyMap<string, ObjectTypeDef>;
    types?: ReadonlyMap<string, TypeDef>;
    attachmentInputs?: boolean;
    inputAliases?: InputAliases;
    names?: ModelNames;
    references?: ReadonlySet<string>;
}

export function generateForTypeDef(type: TypeDef, ctx: GenerateTypeContext = {}): string {
    const values = allowedValues(type);
    if (values) return union(values.map((value) => JSON.stringify(value)));
    switch (type.kind) {
        case "string":
            return "string";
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

        case "subscription":
            return "v.Subscription";
        case "egressReference":
            return `v.EgressReference<${JSON.stringify(type.value.egress)}>`;
        case "ontologyReference":
            return type.value.ontology === undefined
                ? "v.OntologyReference"
                : `v.OntologyReference<${JSON.stringify(type.value.ontology)}>`;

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
            const name = objectType.name;
            if (ctx.references?.has(name))
                throw new Error("Circular object reference primary key for " + name);
            return generateForTypeDef(primaryKey.type, {
                ...ctx,
                references: new Set([...(ctx.references ?? []), name]),
            });
        }

        case "unknown":
            return "unknown";

        case "stream":
            return generateForTypeDef(type.value.elementType, ctx);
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

        case "reference": {
            const raw = type.value.name;
            const name = ctx.names?.types.get(raw) ?? ctx.names?.objects.get(raw) ?? checkTypeName(raw);
            if (ctx.attachmentInputs && ctx.inputAliases) return ctx.inputAliases.get(raw) ?? name;
            return ctx.attachmentInputs && ctx.types && hasAttachments(type, ctx.types)
                ? name + "Input"
                : name;
        }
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

export function generateTypeDefinitions(
    schema: Pick<OntologyIR, "types" | "id">,
    opts: GenerateTypeDefinitionsOpts = {}
): string {
    return renderTypes(schema, opts, modelNames({ types: schema.types }));
}

function renderTypes(
    schema: Pick<OntologyIR, "types"> & Partial<OntologyIR>,
    opts: GenerateTypeDefinitionsOpts,
    names: ModelNames
): string {
    const declarations = [
        ...schema.types.map((t) => ({ ...t, name: names.types.get(t.name)! })),
        ...(schema.objectTypes ?? []).map((o) => ({
            name: names.objects.get(o.name)!,
            description: o.description,
            deprecated: o.deprecated,
            type: { kind: "struct" as const, value: { fields: o.properties } },
        })),
    ];
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("types.ts", "");

    sourceFile.addImportDeclaration({
        moduleSpecifier: opts.valuesImportPath ?? "@party-stack/ontology-spec/values",
        namespaceImport: "v",
    });

    // Each mutation reparses the source. Emit all aliases (including their
    // spacing) together so a large pull does not repeatedly parse its prefix.
    sourceFile.addTypeAliases(
        declarations.map((type, index) => ({
            name: type.name,
            isExported: true,
            leadingTrivia: index ? "\n" : undefined,
            type: nominalType(
                schema.id,
                schema.types[index],
                generateForTypeDef(type.type, { objectTypes: opts.objectTypes, names })
            ),
            docs: buildJsDocs({ description: type.description, deprecated: type.deprecated }),
        }))
    );

    return sourceFile.getFullText().trim();
}

function nominalType(
    origin: string | undefined,
    type: OntologyIR["types"][number] | undefined,
    value: string
) {
    if (!type?.nominal) return value;
    if (!origin) throw new TypeError("A nominal type requires an ontology ID.");
    return "v.Nominal<" + value + ", " + JSON.stringify(origin) + ", " + JSON.stringify(type.name) + ">";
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

/** Reserve the public names before allocating aliases. Both a type and a
 * function called Scan would otherwise compete for ScanInput. */
function inputAliasesFor(ir: OntologyIR, names: ModelNames): InputAliases {
    const types = new Map(ir.types.map((type) => [type.name, type.type]));
    const aliases = new Map<string | ActionTypeDef | FunctionDef, string>();
    for (const type of ir.types)
        if (hasAttachments(type.type, types))
            aliases.set(type.name, names.reserve(names.types.get(type.name)! + "Input"));
    for (const [call, { prefix }] of names.calls)
        if (call.parameters.some((parameter) => hasAttachments(parameter.type, types)))
            aliases.set(call, names.reserve(prefix + "Input"));
    return aliases;
}

function addOntologyAggregateType(
    aliases: Alias[],
    ir: OntologyIR,
    outputTypeName: string,
    inputAliases: InputAliases,
    names: ModelNames
): void {
    const readable = ir.policy && actionReadProperties(ir);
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
                              type: Writers.objectType({
                                  properties: [
                                      { name: "primaryKey", type: JSON.stringify(objectType.primaryKey) },
                                      { name: "properties", type: names.objects.get(objectType.name)! },
                                      {
                                          name: "readable",
                                          type: readable
                                              ? union(
                                                    Array.from(readable.get(objectType.name)!, (name) =>
                                                        JSON.stringify(name)
                                                    )
                                                )
                                              : "keyof " + names.objects.get(objectType.name)!,
                                      },
                                  ],
                              }),
                          })),
                      }),
        },
    ];

    const links = linksByObjectType(ir);
    properties.push({
        name: "linkTypes",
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

    for (const name of ["actionTypes", "functions"] as const) {
        const calls = ir[name];
        properties.push({
            name,
            type:
                calls.length === 0
                    ? "Record<never, never>"
                    : Writers.objectType({
                          properties: calls.map((call) => {
                              const alias = names.calls.get(call)!;
                              const input = inputAliases.get(call);
                              const codes = new Set(
                                  "checks" in call
                                      ? call.checks?.flatMap((check) =>
                                            check.code === undefined ? [] : [JSON.stringify(check.code)]
                                        )
                                      : []
                              );
                              const references =
                                  name === "actionTypes"
                                      ? call.parameters.flatMap((p) =>
                                            p.type.kind === "objectReference"
                                                ? [
                                                      {
                                                          name: renderPropertyName(p.name),
                                                          type: JSON.stringify(p.type.value.objectType),
                                                      },
                                                  ]
                                                : []
                                        )
                                      : [];
                              return {
                                  name: renderPropertyName(call.name),
                                  type: Writers.objectType({
                                      properties: [
                                          { name: "parameters", type: alias.parameters },
                                          ...(codes.size
                                              ? [{ name: "errorCode", type: [...codes].join(" | ") }]
                                              : []),
                                          ...(references.length
                                              ? [
                                                    {
                                                        name: "objectParameters",
                                                        type: Writers.objectType({ properties: references }),
                                                    },
                                                ]
                                              : []),
                                          ...(call.returnType?.kind === "stream"
                                              ? [{ name: "stream", type: "true" }]
                                              : []),
                                          ...(input ? [{ name: "inputParameters", type: input }] : []),
                                          {
                                              name: "returnType",
                                              type: alias.result,
                                          },
                                      ],
                                  }),
                              };
                          }),
                      }),
        });
    }

    aliases.push({
        name: outputTypeName,
        isExported: true,
        type: Writers.objectType({ properties }),
    });
}

function addOntologyContextType(
    aliases: Alias[],
    ir: OntologyIR,
    outputTypeName: string,
    names: ModelNames
): void {
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    const caller = callerType(ir);
    aliases.push({
        name: `${outputTypeName}Context`,
        isExported: true,
        type: caller
            ? `${generateForTypeDef(caller, {
                  objectTypes,
                  names,
              })} & Record<string, unknown>`
            : "Record<string, unknown>",
    });
}

function addParameterTypes(
    aliases: Alias[],
    call: ActionTypeDef | FunctionDef,
    action: boolean,
    context: Required<Pick<GenerateTypeContext, "objectTypes" | "inputAliases" | "names">>
): void {
    const parameterType = (attachmentInputs: boolean) =>
        withWriter(
            Writers.objectType({
                properties: call.parameters.map((parameter) => {
                    const { type, isOptional } = unwrapType(parameter.type);
                    const value = generateForTypeDef(type, { ...context, attachmentInputs });
                    return {
                        name: renderPropertyName(parameter.name),
                        type: isOptional ? union([value, action ? "null" : "undefined"]) : value,
                        hasQuestionToken:
                            isOptional ||
                            ("defaultValue" in parameter && parameter.defaultValue !== undefined),
                    };
                }),
            })
        );
    aliases.push({
        name: context.names.calls.get(call)!.parameters,
        isExported: true,
        type: parameterType(false),
    });
    const input = context.inputAliases.get(call);
    if (input)
        aliases.push({
            name: input,
            isExported: true,
            type: parameterType(true),
        });
}

export function generateTypes(ir: OntologyIR, opts: GenerateTypesOpts = {}): string {
    const outputTypeName = opts.outputTypeName ?? "GeneratedOntology";
    const objectTypes = new Map(ir.objectTypes.map((objectType) => [objectType.name, objectType]));
    const names = modelNames(ir, outputTypeName);
    const typeDefinitions = renderTypes(
        ir,
        {
            objectTypes,
            valuesImportPath: opts.valuesImportPath,
        },
        names
    );
    const project = new Project({ useInMemoryFileSystem: true });
    const aggregateFile = project.createSourceFile("ontology-aggregate.ts", "");
    const aliases: Alias[] = [];
    const inputAliases = inputAliasesFor(ir, names);
    for (const type of ir.types) {
        const input = inputAliases.get(type.name);
        if (input)
            aliases.push({
                name: input,
                isExported: true,
                type: nominalType(
                    ir.id,
                    type,
                    generateForTypeDef(type.type, {
                        objectTypes,
                        names,
                        inputAliases,
                        attachmentInputs: true,
                    })
                ),
            });
    }
    addOntologyContextType(aliases, ir, outputTypeName, names);
    for (const action of ir.actionTypes) {
        if (action.returnType)
            aliases.push({
                name: names.calls.get(action)!.result,
                isExported: true,
                type: generateForTypeDef(action.returnType, { objectTypes, names }),
            });
        addParameterTypes(aliases, action, true, { objectTypes, names, inputAliases });
    }
    for (const fn of ir.functions) {
        addParameterTypes(aliases, fn, false, { objectTypes, names, inputAliases });
        aliases.push({
            name: names.calls.get(fn)!.result,
            isExported: true,
            type: generateForTypeDef(fn.returnType, { objectTypes, names }),
            docs: buildJsDocs({ description: fn.description, deprecated: fn.deprecated }),
        });
    }
    addOntologyAggregateType(aliases, ir, outputTypeName, inputAliases, names);
    aggregateFile.addTypeAliases(aliases);
    return `${typeDefinitions}\n\n${aggregateFile.getFullText().trim()}`.trim();
}
