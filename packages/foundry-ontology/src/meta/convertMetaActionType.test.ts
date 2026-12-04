import { validate, type OntologyIR } from "@party-stack/ontology";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vite-plus/test";
import { convertFoundryMetaActionType } from "./convertMetaActionType.js";
import type { ActionTypeOmsMetadata } from "./loadActionTypeOmsMetadata.js";
import type { ActionParameterV2, ActionTypeFullMetadata } from "@osdk/foundry.ontologies";

function actionType(parameters: Record<string, ActionParameterV2>): ActionTypeFullMetadata {
    return {
        actionType: {
            apiName: "validated-action",
            displayName: "Validated action",
            status: "EXPERIMENTAL",
            parameters,
            rid: "ri.actions.main.action-type.example",
            operations: [],
        },
        fullLogicRules: [],
    };
}

function omsIconMetadata(locator: string, color: string): ActionTypeOmsMetadata {
    return {
        actionType: {
            actionTypeLogic: {
                validation: {
                    parameterValidations: {},
                },
            },
            metadata: {
                displayMetadata: {
                    icon: {
                        type: "blueprint",
                        blueprint: { locator, color },
                    },
                },
            },
        },
        propertyApiNamesByParameter: new Map(),
    } as unknown as ActionTypeOmsMetadata;
}

function objectParameter(objectType: string, required: boolean): ActionParameterV2 {
    return {
        displayName: objectType,
        dataType: {
            type: "object",
            objectTypeApiName: objectType,
            objectApiName: objectType,
        },
        required,
        typeClasses: [],
    };
}

function structListParameter(): ActionParameterV2 {
    return {
        displayName: "Entries",
        dataType: {
            type: "array",
            subType: {
                type: "struct",
                fields: [
                    {
                        name: "code",
                        fieldType: { type: "string" },
                        required: true,
                    },
                    {
                        name: "enabled",
                        fieldType: { type: "boolean" },
                        required: true,
                    },
                ],
            },
        },
        required: false,
        typeClasses: [],
    };
}

function structListField(parameterId: string, field: string): never {
    return {
        type: "structListParameterFieldValue",
        parameterId,
        structParameterFieldApiName: field,
    } as never;
}

function structField(parameterId: string, field: string): never {
    return {
        type: "structParameterFieldValue",
        parameterId,
        structParameterFieldApiName: field,
    } as never;
}

function omsActionMetadata(
    parameterName: string,
    allowedValues: Record<string, unknown>,
    prefill?: Record<string, unknown>,
    resolvedProperty?: {
        parameterId: string;
        propertyTypeId: string;
        propertyApiName: string;
    }
): never {
    return {
        actionType: {
            actionTypeLogic: {
                validation: {
                    parameterValidations: {
                        [parameterName]: {
                            defaultValidation: {
                                display: {
                                    prefill,
                                },
                                validation: {
                                    allowedValues,
                                },
                            },
                        },
                    },
                },
            },
        },
        propertyApiNamesByParameter: resolvedProperty
            ? new Map([
                  [
                      resolvedProperty.parameterId,
                      new Map([[resolvedProperty.propertyTypeId, resolvedProperty.propertyApiName]]),
                  ],
              ])
            : new Map(),
    } as never;
}

function omsOneOf(values: Array<{ label: string; value: string }>, allowed = false): Record<string, unknown> {
    return {
        type: "oneOf",
        oneOf: {
            type: "oneOf",
            oneOf: {
                labelledValues: values.map(({ label, value }) => ({
                    label,
                    value: {
                        type: "string",
                        string: value,
                    },
                })),
                otherValueAllowed: { allowed },
            },
        },
    };
}

function omsTextRegex(regex: string): Record<string, unknown> {
    return {
        type: "text",
        text: {
            type: "text",
            text: {
                regex: {
                    regex,
                    failureMessage: "Invalid value.",
                },
            },
        },
    };
}

describe("convertFoundryMetaActionType parameter validation", () => {
    it("maps the Foundry action type RID to the runtime metadata ID", () => {
        expect(convertFoundryMetaActionType(actionType({}))).toMatchObject({
            id: "ri.actions.main.action-type.example",
            name: "validatedAction",
        });
    });

    it("maps Blueprint icons and colors from OMS action metadata", () => {
        expect(
            convertFoundryMetaActionType(actionType({}), omsIconMetadata("person", "#2d72d2"))
        ).toMatchObject({
            icon: {
                name: "person",
                meta: {
                    blueprint: { name: "person" },
                },
            },
            color: "#2d72d2",
        });
    });

    it("preserves decimal parameters as strings", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                amount: {
                    displayName: "Amount",
                    dataType: {
                        type: "decimal",
                        precision: 38,
                        scale: 18,
                    },
                    required: true,
                    typeClasses: [],
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "string",
            value: {},
        });
    });

    it("preserves object references nested inside array structs", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                entries: {
                    displayName: "Entries",
                    dataType: {
                        type: "array",
                        subType: {
                            type: "struct",
                            fields: [
                                {
                                    name: "part",
                                    fieldType: {
                                        type: "object",
                                        objectTypeApiName: "Part",
                                        objectApiName: "part",
                                    },
                                    required: true,
                                },
                            ],
                        },
                    },
                    required: true,
                    typeClasses: [],
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "list",
            value: {
                elementType: {
                    kind: "struct",
                    value: {
                        fields: [
                            {
                                name: "part",
                                displayName: "part",
                                type: {
                                    kind: "objectReference",
                                    value: { objectType: "Part" },
                                },
                            },
                        ],
                    },
                },
            },
        });
    });

    it("converts public arraySize validation to inclusive list size bounds", () => {
        const list = (required: boolean, arraySize?: { gte?: number; lte?: number }): ActionParameterV2 => ({
            displayName: "Tags",
            dataType: { type: "array", subType: { type: "string" } },
            required,
            typeClasses: [],
            ...(arraySize && { validation: { defaultValidation: { arraySize } } }),
        });
        const result = convertFoundryMetaActionType(
            actionType({
                bounded: list(true, { gte: 1, lte: 3 }),
                atLeast: list(false, { gte: 2 }),
                atMost: list(true, { lte: 5 }),
                unconstrained: list(true),
                empty: list(true, {}),
            })
        );
        const types = Object.fromEntries(
            result.parameters.map((parameter) => [parameter.name, parameter.type])
        );
        const elementType = { kind: "string", value: {} };

        expect(types).toEqual({
            bounded: { kind: "list", value: { elementType, size: { min: 1, max: 3 } } },
            atLeast: {
                kind: "optional",
                value: { type: { kind: "list", value: { elementType, size: { min: 2 } } } },
            },
            atMost: { kind: "list", value: { elementType, size: { max: 5 } } },
            unconstrained: { kind: "list", value: { elementType } },
            empty: { kind: "list", value: { elementType } },
        });
        expect(types.unconstrained?.kind === "list" && "size" in types.unconstrained.value).toBe(false);
    });

    it("converts closed one-of string validation to an enum constraint", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                status: {
                    displayName: "Status",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                    validation: {
                        defaultValidation: {
                            allowedValues: {
                                type: "oneOf",
                                options: [
                                    { displayName: "Open", value: "open" },
                                    { displayName: "Closed", value: "closed" },
                                ],
                                otherValuesAllowed: false,
                            },
                        },
                    },
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "string",
            value: {
                constraint: {
                    kind: "enum",
                    value: {
                        options: [
                            { value: "open", label: "Open" },
                            { value: "closed", label: "Closed" },
                        ],
                    },
                },
            },
        });
    });

    it("preserves one-of suggestions that permit other values", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                status: {
                    displayName: "Status",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                    validation: {
                        defaultValidation: {
                            allowedValues: {
                                type: "oneOf",
                                options: [{ displayName: "Open", value: "open" }],
                                otherValuesAllowed: true,
                            },
                        },
                    },
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "string",
            value: {
                suggestions: [
                    {
                        value: "open",
                        label: "Open",
                    },
                ],
            },
        });
    });

    it("converts text regex validation to a regex constraint", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                postalCode: {
                    displayName: "Postal code",
                    dataType: { type: "string" },
                    required: false,
                    typeClasses: [],
                    validation: {
                        defaultValidation: {
                            allowedValues: {
                                type: "text",
                                regex: "^\\d{5}$",
                            },
                        },
                    },
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "string",
                    value: {
                        constraint: {
                            kind: "regex",
                            value: { regex: "^\\d{5}$" },
                        },
                    },
                },
            },
        });
    });

    it("references value types so their existing constraints are reused", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                postalCode: {
                    displayName: "Postal code",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                    validation: {
                        defaultValidation: {
                            allowedValues: {
                                type: "valueType",
                                apiName: "PostalCode",
                                rid: "ri.ontology.main.value-type.example",
                                versionId: "1",
                            },
                        },
                    },
                },
            })
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "ref",
            value: { name: "PostalCode" },
        });
    });

    it("maps Foundry current user arguments to the canonical userId context", () => {
        const metadata = actionType({});
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Task",
                propertyArguments: {
                    createdBy: {
                        type: "currentUser",
                    },
                },
                structPropertyArguments: {},
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).logic).toEqual([
            {
                kind: "createObject",
                value: {
                    objectType: "Task",
                    values: [
                        {
                            property: ["createdBy"],
                            value: {
                                kind: "contextReference",
                                value: {
                                    name: "userId",
                                },
                            },
                        },
                    ],
                },
            },
        ]);
    });
});

describe("convertFoundryMetaActionType mutation targets", () => {
    it("requires an optional object-reference update target", () => {
        const metadata = actionType({
            survey: objectParameter("HospitalSurveyDev", false),
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "survey",
                propertyArguments: {},
                structPropertyArguments: {},
            } as never,
        ];

        const result = convertFoundryMetaActionType(metadata);

        expect(result.parameters[0]?.type).toEqual({
            kind: "objectReference",
            value: { objectType: "HospitalSurveyDev" },
        });
        expect(result.logic[0]).toMatchObject({
            kind: "updateObject",
            value: { object: { name: "survey" } },
        });
    });

    it("requires an optional object-reference delete target", () => {
        const metadata = actionType({
            survey: objectParameter("HospitalSurveyDev", false),
        });
        metadata.fullLogicRules = [
            {
                type: "deleteObject",
                objectToDelete: "survey",
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).parameters[0]?.type).toEqual({
            kind: "objectReference",
            value: { objectType: "HospitalSurveyDev" },
        });
    });

    it("keeps an object-list delete target as a list of references", () => {
        const metadata = actionType({
            surveys: {
                displayName: "Surveys",
                dataType: {
                    type: "array",
                    subType: {
                        type: "object",
                        objectTypeApiName: "HospitalSurveyDev",
                        objectApiName: "HospitalSurveyDev",
                    },
                },
                required: false,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [{ type: "deleteObject", objectToDelete: "surveys" } as never];

        const result = convertFoundryMetaActionType(metadata);

        expect(result.parameters[0]?.type).toEqual({
            kind: "list",
            value: { elementType: { kind: "objectReference", value: { objectType: "HospitalSurveyDev" } } },
        });
        expect(result.logic[0]).toEqual({ kind: "deleteObject", value: { object: { name: "surveys" } } });
    });

    it("leaves an already-required mutation target unchanged", () => {
        const metadata = actionType({
            survey: objectParameter("HospitalSurveyDev", true),
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "survey",
                propertyArguments: {},
                structPropertyArguments: {},
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).parameters[0]?.type).toEqual({
            kind: "objectReference",
            value: { objectType: "HospitalSurveyDev" },
        });
    });

    it("preserves optional object references that are not mutation targets", () => {
        const metadata = actionType({
            survey: objectParameter("HospitalSurveyDev", true),
            relatedSurvey: objectParameter("HospitalSurveyDev", false),
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "survey",
                propertyArguments: {
                    relatedSurvey: {
                        type: "parameterId",
                        parameterId: "relatedSurvey",
                    },
                },
                structPropertyArguments: {},
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).parameters[1]?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "objectReference",
                    value: { objectType: "HospitalSurveyDev" },
                },
            },
        });
    });

    it("preserves optional scalar property parameters", () => {
        const metadata = actionType({
            survey: objectParameter("HospitalSurveyDev", true),
            status: {
                displayName: "Status",
                dataType: { type: "string" },
                required: false,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "survey",
                propertyArguments: {
                    status: {
                        type: "parameterId",
                        parameterId: "status",
                    },
                },
                structPropertyArguments: {},
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).parameters[1]?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "string",
                    value: {},
                },
            },
        });
    });

    it("normalizes only update and delete targets across multiple rules", () => {
        const metadata = actionType({
            surveyToUpdate: objectParameter("HospitalSurveyDev", false),
            surveyToDelete: objectParameter("HospitalSurveyDev", false),
            surveyToRead: objectParameter("HospitalSurveyDev", false),
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "surveyToUpdate",
                propertyArguments: {
                    copiedStatus: {
                        type: "objectParameterPropertyValue",
                        parameterId: "surveyToRead",
                        propertyTypeApiName: "status",
                    },
                },
                structPropertyArguments: {},
            },
            {
                type: "deleteObject",
                objectToDelete: "surveyToDelete",
            },
        ] as never;

        const result = convertFoundryMetaActionType(metadata);

        expect(result.parameters.map(({ name, type }) => [name, type.kind])).toEqual([
            ["surveyToUpdate", "objectReference"],
            ["surveyToDelete", "objectReference"],
            ["surveyToRead", "optional"],
        ]);
    });
});

describe("convertFoundryMetaActionType struct assignments", () => {
    it.each([
        {
            name: "create-object",
            rule: {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structListField("entries", "enabled"),
                    },
                },
            },
            expectedKind: "createObject",
        },
        {
            name: "update-object",
            rule: {
                type: "modifyObject",
                objectToModify: "record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structListField("entries", "enabled"),
                    },
                },
            },
            expectedKind: "updateObject",
        },
    ])("converts a complete $name list mapping to a map expression", ({ rule, expectedKind }) => {
        const metadata = actionType({
            entries: structListParameter(),
            record: {
                displayName: "Record",
                dataType: {
                    type: "object",
                    objectTypeApiName: "Record",
                    objectApiName: "record",
                },
                required: true,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [rule as never];

        expect(convertFoundryMetaActionType(metadata).logic).toMatchObject([
            {
                kind: expectedKind,
                value: {
                    values: [
                        {
                            property: ["entries"],
                            value: {
                                kind: "map",
                                value: {
                                    source: {
                                        kind: "inputReference",
                                        value: {
                                            name: "entries",
                                        },
                                    },
                                    binding: "item",
                                    body: {
                                        kind: "struct",
                                        value: {
                                            fields: [
                                                {
                                                    name: "code",
                                                    value: {
                                                        kind: "getAt",
                                                        value: {
                                                            source: {
                                                                kind: "localReference",
                                                                value: {
                                                                    name: "item",
                                                                },
                                                            },
                                                            path: ["code"],
                                                        },
                                                    },
                                                },
                                                {
                                                    name: "enabled",
                                                    value: {
                                                        kind: "getAt",
                                                        value: {
                                                            source: {
                                                                kind: "localReference",
                                                                value: {
                                                                    name: "item",
                                                                },
                                                            },
                                                            path: ["enabled"],
                                                        },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        ]);
    });

    it("preserves nested assignments for an ordinary struct", () => {
        const metadata = actionType({
            details: {
                displayName: "Details",
                dataType: {
                    type: "struct",
                    fields: [
                        {
                            name: "code",
                            fieldType: { type: "string" },
                            required: true,
                        },
                    ],
                },
                required: true,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: {
                    details: {
                        code: structField("details", "code"),
                    },
                },
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).logic).toMatchObject([
            {
                value: {
                    values: [
                        {
                            property: ["details", "code"],
                            value: {
                                kind: "getAt",
                                value: {
                                    source: {
                                        kind: "inputReference",
                                        value: { name: "details" },
                                    },
                                    path: ["code"],
                                },
                            },
                        },
                    ],
                },
            },
        ]);
    });

    it.each([
        {
            name: "partial",
            fields: {
                code: structListField("entries", "code"),
            },
            expectedFields: [
                {
                    name: "code",
                    value: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "localReference",
                                value: { name: "item" },
                            },
                            path: ["code"],
                        },
                    },
                },
            ],
        },
        {
            name: "renamed",
            fields: {
                renamedCode: structListField("entries", "code"),
                enabled: structListField("entries", "enabled"),
            },
            expectedFields: [
                {
                    name: "renamedCode",
                    value: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "localReference",
                                value: { name: "item" },
                            },
                            path: ["code"],
                        },
                    },
                },
                {
                    name: "enabled",
                    value: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "localReference",
                                value: { name: "item" },
                            },
                            path: ["enabled"],
                        },
                    },
                },
            ],
        },
    ])("converts a $name list mapping to a map expression", ({ fields, expectedFields }) => {
        const metadata = actionType({
            entries: structListParameter(),
        });
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: { entries: fields },
            } as never,
        ];

        expect(convertFoundryMetaActionType(metadata).logic).toMatchObject([
            {
                value: {
                    values: [
                        {
                            property: ["entries"],
                            value: {
                                kind: "map",
                                value: {
                                    source: {
                                        kind: "inputReference",
                                        value: {
                                            name: "entries",
                                        },
                                    },
                                    binding: "item",
                                    body: {
                                        kind: "struct",
                                        value: {
                                            fields: expectedFields,
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        ]);
    });

    it("rejects mappings driven by multiple list parameters", () => {
        const metadata = actionType({
            entries: structListParameter(),
            otherEntries: structListParameter(),
        });
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structListField("otherEntries", "enabled"),
                    },
                },
            } as never,
        ];

        expect(() => convertFoundryMetaActionType(metadata)).toThrow(
            'Unsupported Foundry list-of-struct assignment for property "entries": fields are mapped from multiple list parameters'
        );
    });

    it("rejects mappings that mix list and non-list struct fields", () => {
        const metadata = actionType({
            entries: structListParameter(),
            details: {
                displayName: "Details",
                dataType: {
                    type: "struct",
                    fields: [
                        {
                            name: "enabled",
                            fieldType: { type: "boolean" },
                            required: true,
                        },
                    ],
                },
                required: true,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structField("details", "enabled"),
                    },
                },
            } as never,
        ];

        expect(() => convertFoundryMetaActionType(metadata)).toThrow(
            'Unsupported Foundry list-of-struct assignment for property "entries": list fields are mixed with non-list struct field arguments'
        );
    });

    it("produces action IR that passes ontology validation", () => {
        const metadata = actionType({
            entries: structListParameter(),
            record: {
                displayName: "Record",
                dataType: {
                    type: "object",
                    objectTypeApiName: "Record",
                    objectApiName: "record",
                },
                required: true,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [
            {
                type: "createObject",
                objectTypeApiName: "Record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structListField("entries", "enabled"),
                    },
                    summaries: {
                        identifier: structListField("entries", "code"),
                    },
                },
            },
            {
                type: "modifyObject",
                objectToModify: "record",
                propertyArguments: {},
                structPropertyArguments: {
                    entries: {
                        code: structListField("entries", "code"),
                        enabled: structListField("entries", "enabled"),
                    },
                },
            },
        ] as never;
        const converted = convertFoundryMetaActionType(metadata);
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Record",
                    displayName: "Record",
                    pluralDisplayName: "Records",
                    primaryKey: "id",
                    properties: [
                        {
                            name: "id",
                            displayName: "ID",
                            type: { kind: "string", value: {} },
                        },
                        {
                            name: "entries",
                            displayName: "Entries",
                            type: converted.parameters[0]!.type,
                        },
                        {
                            name: "summaries",
                            displayName: "Summaries",
                            type: {
                                kind: "optional",
                                value: {
                                    type: {
                                        kind: "list",
                                        value: {
                                            elementType: {
                                                kind: "struct",
                                                value: {
                                                    fields: [
                                                        {
                                                            name: "identifier",
                                                            displayName: "Identifier",
                                                            type: {
                                                                kind: "string",
                                                                value: {},
                                                            },
                                                        },
                                                    ],
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [converted],
            queryFunctionTypes: [],
        };

        expect(validate(ontology)).toEqual({ kind: "ok" });
    });
});

describe("convertFoundryMetaActionType list-of-object property arguments", () => {
    function facilityList(subType: ActionParameterV2["dataType"]): ActionParameterV2 {
        return {
            displayName: "Facilities",
            dataType: { type: "array", subType } as ActionParameterV2["dataType"],
            required: true,
            typeClasses: [],
        };
    }
    function copyFacilityCodes(metadata: ActionTypeFullMetadata) {
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "task",
                propertyArguments: {
                    facilityCodes: {
                        type: "objectParameterPropertyValue",
                        parameterId: "facilities",
                        propertyTypeApiName: "code",
                    },
                },
                structPropertyArguments: {},
            },
        ] as never;
        return metadata;
    }

    it("maps a property of a list-of-objects parameter over each looked-up object", () => {
        const converted = convertFoundryMetaActionType(
            copyFacilityCodes(
                actionType({
                    task: objectParameter("Task", true),
                    facilities: facilityList(objectParameter("Facility", true).dataType),
                })
            )
        );
        const step = converted.logic[0]!;
        expect(step.kind === "updateObject" && step.value.values).toEqual([
            {
                property: ["facilityCodes"],
                value: {
                    kind: "map",
                    value: {
                        source: { kind: "inputReference", value: { name: "facilities" } },
                        binding: "item",
                        body: {
                            kind: "getAt",
                            value: {
                                source: {
                                    kind: "lookup",
                                    value: { reference: { kind: "localReference", value: { name: "item" } } },
                                },
                                path: ["code"],
                            },
                        },
                    },
                },
            },
        ]);
        const string = { kind: "string", value: {} } as const;
        const objectType = (
            name: string,
            properties: Array<[string, OntologyIR["types"][number]["type"]]>
        ) => ({
            name,
            displayName: name,
            pluralDisplayName: `${name}s`,
            primaryKey: "id",
            properties: [["id", string] as const, ...properties].map(([property, type]) => ({
                name: property,
                displayName: property,
                type,
            })),
        });
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                objectType("Task", [["facilityCodes", { kind: "list", value: { elementType: string } }]]),
                objectType("Facility", [["code", string]]),
            ],
            linkTypes: [],
            actionTypes: [converted],
            queryFunctionTypes: [],
        };
        expect(validate(ontology)).toEqual({ kind: "ok" });
    });

    it("rejects a property argument over a list parameter that does not hold objects", () => {
        expect(() =>
            convertFoundryMetaActionType(
                copyFacilityCodes(
                    actionType({
                        task: objectParameter("Task", true),
                        facilities: facilityList({ type: "string" }),
                    })
                )
            )
        ).toThrow(/not an object or a list of objects/);
    });
});

describe("convertFoundryMetaActionType OMS string constraints", () => {
    it("uses a closed OMS one-of and preserves its prefill", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                country: {
                    displayName: "Country",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                },
            }),
            omsActionMetadata(
                "country",
                omsOneOf([
                    { label: "United States", value: "US" },
                    { label: "Canada", value: "CA" },
                ]),
                {
                    type: "staticValue",
                    staticValue: {
                        type: "string",
                        string: "US",
                    },
                }
            )
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "string",
            value: {
                constraint: {
                    kind: "enum",
                    value: {
                        options: [
                            { value: "US", label: "United States" },
                            { value: "CA", label: "Canada" },
                        ],
                    },
                },
            },
        });
        expect(result.parameters[0]?.defaultValue).toEqual({
            kind: "literal",
            value: { value: "US" },
        });
    });

    it("preserves open OMS one-of values as optional string suggestions", () => {
        const metadata = actionType({
            country: {
                displayName: "Country",
                dataType: { type: "string" },
                required: false,
                typeClasses: [],
            },
            claim: {
                displayName: "Claim",
                dataType: {
                    type: "object",
                    objectTypeApiName: "Claim",
                    objectApiName: "claim",
                },
                required: true,
                typeClasses: [],
            },
        });
        metadata.fullLogicRules = [
            {
                type: "modifyObject",
                objectToModify: "claim",
                propertyArguments: {
                    country: {
                        type: "parameterId",
                        parameterId: "country",
                    },
                },
                structPropertyArguments: {},
            } as never,
        ];
        const result = convertFoundryMetaActionType(
            metadata,
            omsActionMetadata(
                "country",
                omsOneOf(
                    [
                        { label: "United States", value: "US" },
                        { label: "Mexico", value: "MX" },
                        { label: "Canada", value: "CA" },
                    ],
                    true
                ),
                {
                    type: "objectParameterPropertyValue",
                    objectParameterPropertyValue: {
                        parameterId: "claim",
                        propertyTypeId: "country",
                    },
                },
                {
                    propertyTypeId: "country",
                    parameterId: "claim",
                    propertyApiName: "country",
                }
            )
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "string",
                    value: {
                        suggestions: [
                            {
                                value: "US",
                                label: "United States",
                            },
                            {
                                value: "MX",
                                label: "Mexico",
                            },
                            {
                                value: "CA",
                                label: "Canada",
                            },
                        ],
                    },
                },
            },
        });
        expect(result.parameters[0]?.defaultValue).toEqual({
            kind: "getAt",
            value: {
                source: {
                    kind: "lookup",
                    value: {
                        reference: {
                            kind: "inputReference",
                            value: { name: "claim" },
                        },
                    },
                },
                path: ["country"],
            },
        });
    });

    it("applies an OMS enum inside optional strings", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                country: {
                    displayName: "Country",
                    dataType: { type: "string" },
                    required: false,
                    typeClasses: [],
                },
            }),
            omsActionMetadata("country", omsOneOf([{ label: "United States", value: "US" }]))
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "string",
                    value: {
                        constraint: {
                            kind: "enum",
                            value: {
                                options: [
                                    {
                                        value: "US",
                                        label: "United States",
                                    },
                                ],
                            },
                        },
                    },
                },
            },
        });
    });

    it("applies OMS constraints to string list element types", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                countries: {
                    displayName: "Countries",
                    dataType: {
                        type: "array",
                        subType: { type: "string" },
                    },
                    required: true,
                    typeClasses: [],
                },
            }),
            omsActionMetadata("countries", omsOneOf([{ label: "United States", value: "US" }]))
        );

        expect(result.parameters[0]?.type).toMatchObject({
            kind: "list",
            value: {
                elementType: {
                    kind: "string",
                    value: {
                        constraint: {
                            kind: "enum",
                        },
                    },
                },
            },
        });
    });

    it("uses an OMS text regex when public metadata has none", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                postalCode: {
                    displayName: "Postal code",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                },
            }),
            omsActionMetadata("postalCode", omsTextRegex("^\\d{5}$"))
        );

        expect(result.parameters[0]?.type).toEqual({
            kind: "string",
            value: {
                constraint: {
                    kind: "regex",
                    value: { regex: "^\\d{5}$" },
                },
            },
        });
    });

    it("keeps public string constraints when OMS also supplies one", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                country: {
                    displayName: "Country",
                    dataType: { type: "string" },
                    required: true,
                    typeClasses: [],
                    validation: {
                        defaultValidation: {
                            allowedValues: {
                                type: "oneOf",
                                options: [
                                    {
                                        displayName: "Public option",
                                        value: "public",
                                    },
                                ],
                                otherValuesAllowed: false,
                            },
                        },
                    },
                },
            }),
            omsActionMetadata("country", omsOneOf([{ label: "OMS option", value: "oms" }]))
        );

        expect(result.parameters[0]?.type).toMatchObject({
            kind: "string",
            value: {
                constraint: {
                    kind: "enum",
                    value: {
                        options: [
                            {
                                value: "public",
                                label: "Public option",
                            },
                        ],
                    },
                },
            },
        });
    });
});

describe("convertFoundryMetaActionType OMS struct field validations", () => {
    const options = [{ value: "high", label: "High severity" }];
    const fields = [
        { name: "severity", fieldType: { type: "string" as const }, required: false },
        { name: "category", fieldType: { type: "string" as const }, required: false },
        {
            name: "tags",
            fieldType: { type: "array" as const, itemType: { type: "string" as const } },
            required: false,
        },
        { name: "code", fieldType: { type: "string" as const }, required: true },
    ];

    it.each([false, true])("converts field validation through optional list wrappers: %s", (list) => {
        const struct = { type: "struct" as const, fields };
        const metadata = actionType({
            issues: {
                displayName: "Issues",
                dataType: list ? { type: "array", subType: struct } : struct,
                required: !list,
                typeClasses: [],
            },
        });
        const oms = {
            actionType: {
                actionTypeLogic: {
                    validation: {
                        parameterValidations: {
                            issues: {
                                defaultValidation: { display: {} },
                                structFieldValidations: Object.fromEntries(
                                    Object.entries({
                                        severity: omsOneOf(options),
                                        category: omsOneOf(options, true),
                                        tags: omsOneOf(options, true),
                                        code: omsTextRegex("^[A-Z]+$"),
                                    }).map(([name, allowedValues]) => [
                                        name,
                                        { defaultValidation: { validation: { allowedValues } } },
                                    ])
                                ),
                            },
                        },
                    },
                },
            },
            propertyApiNamesByParameter: new Map(),
        } as unknown as ActionTypeOmsMetadata;
        const result = convertFoundryMetaActionType(metadata, oms);
        let type = result.parameters[0]!.type;
        if (list) {
            if (type.kind !== "optional") throw new Error("Expected optional list");
            if (type.value.type.kind !== "list") throw new Error("Expected list");
            type = type.value.type.value.elementType;
        }
        expect(type.kind).toBe("struct");
        if (type.kind !== "struct") throw new Error("Expected struct");
        expect(type.value.fields).toEqual([
            {
                name: "severity",
                displayName: "severity",
                type: {
                    kind: "optional",
                    value: {
                        type: {
                            kind: "string",
                            value: { constraint: { kind: "enum", value: { options } } },
                        },
                    },
                },
            },
            {
                name: "category",
                displayName: "category",
                type: {
                    kind: "optional",
                    value: {
                        type: {
                            kind: "string",
                            value: { suggestions: options },
                        },
                    },
                },
            },
            {
                name: "tags",
                displayName: "tags",
                type: {
                    kind: "optional",
                    value: {
                        type: {
                            kind: "list",
                            value: {
                                elementType: {
                                    kind: "string",
                                    value: { suggestions: options },
                                },
                            },
                        },
                    },
                },
            },
            {
                name: "code",
                displayName: "code",
                type: {
                    kind: "string",
                    value: {
                        constraint: { kind: "regex", value: { regex: "^[A-Z]+$" } },
                    },
                },
            },
        ]);
        expect(convertFoundryMetaActionType(metadata).parameters[0]?.type).toEqual(
            convertFoundryMetaActionType(metadata, {
                ...oms,
                actionType: {
                    ...oms.actionType,
                    actionTypeLogic: {
                        ...oms.actionType.actionTypeLogic,
                        validation: {
                            ...oms.actionType.actionTypeLogic.validation,
                            parameterValidations: {},
                        },
                    },
                },
            }).parameters[0]?.type
        );
    });

    it.each([false, true])("retains top-level open string suggestions, list: %s", (list) => {
        const result = convertFoundryMetaActionType(
            actionType({
                tags: {
                    displayName: "Tags",
                    dataType: list ? { type: "array", subType: { type: "string" } } : { type: "string" },
                    required: false,
                    typeClasses: [],
                },
            }),
            omsActionMetadata("tags", omsOneOf(options, true))
        );
        let type = result.parameters[0]!.type;
        if (type.kind !== "optional") throw new Error("Expected optional type");
        type = type.value.type;
        if (type.kind === "list") type = type.value.elementType;
        expect(type).toEqual({ kind: "string", value: { suggestions: options } });
    });
});

describe("convertFoundryMetaActionType OMS defaults", () => {
    it("converts static and object-property prefills to parameter defaults", () => {
        const metadata = actionType({
            assignee: {
                displayName: "Assignee",
                dataType: {
                    type: "object",
                    objectTypeApiName: "User",
                    objectApiName: "User",
                },
                required: true,
                typeClasses: [],
            },
            assigneeName: {
                displayName: "Assignee name",
                dataType: { type: "string" },
                required: false,
                typeClasses: [],
            },
            notes: {
                displayName: "Notes",
                dataType: { type: "string" },
                required: false,
                typeClasses: [],
            },
        });
        const result = convertFoundryMetaActionType(metadata, {
            actionType: {
                actionTypeLogic: {
                    validation: {
                        parameterValidations: {
                            assigneeName: {
                                defaultValidation: {
                                    display: {
                                        prefill: {
                                            type: "objectParameterPropertyValue",
                                            objectParameterPropertyValue: {
                                                parameterId: "assignee",
                                                propertyTypeId: "legacy-display-name-id",
                                            },
                                        },
                                    },
                                },
                            },
                            notes: {
                                defaultValidation: {
                                    display: {
                                        prefill: {
                                            type: "staticValue",
                                            staticValue: {
                                                type: "string",
                                                string: "from-foundry",
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            propertyApiNamesByParameter: new Map([
                ["assignee", new Map([["legacy-display-name-id", "displayName"]])],
            ]),
        } as never);

        expect(result.parameters).toMatchObject([
            {
                name: "assignee",
            },
            {
                name: "assigneeName",
                defaultValue: {
                    kind: "getAt",
                    value: {
                        source: {
                            kind: "lookup",
                            value: {
                                reference: {
                                    kind: "inputReference",
                                    value: { name: "assignee" },
                                },
                            },
                        },
                        path: ["displayName"],
                    },
                },
            },
            {
                name: "notes",
                defaultValue: {
                    kind: "literal",
                    value: {
                        value: "from-foundry",
                    },
                },
            },
        ]);
    });

    it("omits object-query prefills", () => {
        const objectSet = {
            objectSet: {
                startingObjectSet: {
                    type: "base",
                    base: { objectTypeId: "jfubb6is.user" },
                },
                transforms: [
                    {
                        type: "propertyFilter",
                        propertyFilter: {
                            type: "exactMatch",
                            exactMatch: {
                                propertyId: "email",
                                terms: [
                                    {
                                        type: "string",
                                        string: "owner@example.com",
                                    },
                                ],
                            },
                        },
                    },
                    {
                        type: "propertyFilter",
                        propertyFilter: {
                            type: "parameterizedExactMatch",
                            parameterizedExactMatch: {
                                propertyId: "department",
                                terms: [
                                    {
                                        type: "unresolved",
                                        unresolved: {
                                            parameterId: "departments",
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
            },
            conditionValues: {
                departments: {
                    type: "staticValue",
                    staticValue: {
                        type: "stringList",
                        stringList: {
                            strings: ["Engineering", "Operations"],
                        },
                    },
                },
            },
        };
        const result = convertFoundryMetaActionType(
            actionType({
                assignee: {
                    displayName: "Assignee",
                    dataType: {
                        type: "object",
                        objectTypeApiName: "User",
                        objectApiName: "jfubb6is.user",
                    },
                    required: false,
                    typeClasses: [],
                },
            }),
            {
                actionType: {
                    actionTypeLogic: {
                        validation: {
                            parameterValidations: {
                                assignee: {
                                    defaultValidation: {
                                        display: {
                                            prefill: {
                                                type: "objectQueryPrefill",
                                                objectQueryPrefill: {
                                                    objectSet,
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                propertyApiNamesByParameter: new Map(),
            } as never
        );

        expect(result.parameters[0]?.defaultValue).toBeUndefined();
    });

    it("normalizes typed OMS date and list values", () => {
        const result = convertFoundryMetaActionType(
            actionType({
                dueDate: {
                    displayName: "Due date",
                    dataType: { type: "date" },
                    required: false,
                    typeClasses: [],
                },
                tags: {
                    displayName: "Tags",
                    dataType: {
                        type: "array",
                        subType: { type: "string" },
                    },
                    required: false,
                    typeClasses: [],
                },
            }),
            {
                actionType: {
                    actionTypeLogic: {
                        validation: {
                            parameterValidations: {
                                dueDate: {
                                    defaultValidation: {
                                        display: {
                                            prefill: {
                                                type: "staticValue",
                                                staticValue: {
                                                    type: "date",
                                                    date: {
                                                        dateValue: "2026-08-31",
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                                tags: {
                                    defaultValidation: {
                                        display: {
                                            prefill: {
                                                type: "staticValue",
                                                staticValue: {
                                                    type: "stringList",
                                                    stringList: {
                                                        strings: ["priority", "customer"],
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                propertyApiNamesByParameter: new Map(),
            } as never
        );

        const dueDateDefault = result.parameters[0]?.defaultValue;
        const tagsDefault = result.parameters[1]?.defaultValue;
        expect(dueDateDefault?.kind).toBe("literal");
        expect(tagsDefault?.kind).toBe("literal");
        if (dueDateDefault?.kind !== "literal" || tagsDefault?.kind !== "literal") {
            throw new Error("Expected literal defaults.");
        }
        const date = dueDateDefault.value.value;
        expect(date).toBeInstanceOf(Temporal.PlainDate);
        expect((date as Temporal.PlainDate).toString()).toBe("2026-08-31");
        expect(tagsDefault.value.value).toEqual(["priority", "customer"]);
    });
});
