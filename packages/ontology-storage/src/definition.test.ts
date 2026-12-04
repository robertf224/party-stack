import { it } from "@effect/vitest";
import { o } from "@party-stack/ontology-spec";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { Arbitrary, Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import { ontologyDefinitionContractSignature, ontologyDefinitionSignature } from "./definition.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const definition: OntologyIR = {
    objectTypes: [],
    actionTypes: [],
    linkTypes: [],
    queryFunctionTypes: [],
    types: [],
};

test("definition identity survives wire decoding and reordered object keys", () => {
    const decoded = Schema.decodeUnknownSync(OntologyIRSchema)(definition);
    const reordered = Object.fromEntries(Object.entries(decoded).reverse()) as OntologyIR;
    expect(ontologyDefinitionSignature(reordered)).toBe(ontologyDefinitionSignature(definition));
});

test("definition identity ignores the order of named collections and of properties", () => {
    const type = (name: string, properties = ["id", "label"]) => ({
        name,
        displayName: name,
        pluralDisplayName: name,
        primaryKey: "id",
        properties: properties.map((property) => ({
            name: property,
            displayName: property,
            type: o.string({}),
        })),
    });
    const ordered: OntologyIR = { ...definition, objectTypes: [type("A"), type("B")] };
    const swapped: OntologyIR = { ...definition, objectTypes: [type("B"), type("A")] };
    expect(ontologyDefinitionSignature(swapped)).toBe(ontologyDefinitionSignature(ordered));
    expect(ontologyDefinitionContractSignature(swapped)).toBe(ontologyDefinitionContractSignature(ordered));
    // An optional field set to undefined is the same as one left out.
    expect(ontologyDefinitionSignature({ ...ordered, policy: undefined, description: undefined })).toBe(
        ontologyDefinitionSignature(ordered)
    );
    const reorderedProperties: OntologyIR = {
        ...definition,
        objectTypes: [type("A", ["label", "id"]), type("B")],
    };
    // Properties are named; their order is for display only.
    expect(ontologyDefinitionSignature(reorderedProperties)).toBe(ontologyDefinitionSignature(ordered));
    expect(ontologyDefinitionContractSignature(reorderedProperties)).toBe(
        ontologyDefinitionContractSignature(ordered)
    );
    // A renamed property is a different definition.
    expect(
        ontologyDefinitionSignature({ ...definition, objectTypes: [type("A", ["id", "title"]), type("B")] })
    ).not.toBe(ontologyDefinitionSignature(ordered));
});

test("provider ids identify a definition but are not part of its contract", () => {
    const withId = (id?: string): OntologyIR => ({
        ...definition,
        objectTypes: [
            {
                ...(id === undefined ? {} : { id }),
                name: "A",
                displayName: "A",
                pluralDisplayName: "A",
                primaryKey: "id",
                properties: [{ name: "id", displayName: "id", type: o.string({}) }],
            },
        ],
    });
    // A generated definition without ids is compatible with the provider's.
    expect(ontologyDefinitionContractSignature(withId("one"))).toBe(
        ontologyDefinitionContractSignature(withId())
    );
    expect(ontologyDefinitionSignature(withId("one"))).not.toBe(ontologyDefinitionSignature(withId("two")));
    // An id equal to its default (the name) is the same as none.
    expect(ontologyDefinitionSignature(withId("A"))).toBe(ontologyDefinitionSignature(withId()));
});

test("definition identity ignores the order of action and query function parameters", () => {
    const parameters = (names: string[]) =>
        names.map((name) => ({ name, displayName: name, type: o.string({}) }));
    const withParameters = (names: string[]): OntologyIR => ({
        ...definition,
        actionTypes: [{ name: "submit", displayName: "Submit", parameters: parameters(names), logic: [] }],
        queryFunctionTypes: [
            {
                name: "lookup",
                displayName: "Lookup",
                parameters: parameters(names),
                returnType: o.string({}),
            },
        ],
    });
    expect(ontologyDefinitionSignature(withParameters(["b", "a"]))).toBe(
        ontologyDefinitionSignature(withParameters(["a", "b"]))
    );
    expect(ontologyDefinitionContractSignature(withParameters(["b", "a"]))).toBe(
        ontologyDefinitionContractSignature(withParameters(["a", "b"]))
    );
});

test("definition identity ignores the order of struct fields wherever a definition declares types", () => {
    const struct = (names: string[]) =>
        o.struct({ fields: names.map((name) => ({ name, displayName: name, type: o.string({}) })) });
    // Providers may list a struct's fields in a different order on every request.
    const withStruct = (names: string[]): OntologyIR => ({
        ...definition,
        context: { type: struct(names) },
        types: [{ name: "Pair", type: struct(names) }],
        objectTypes: [
            {
                name: "Item",
                displayName: "Item",
                pluralDisplayName: "Items",
                primaryKey: "id",
                properties: [
                    { name: "id", displayName: "Id", type: o.string({}) },
                    { name: "pair", displayName: "Pair", type: o.optional({ type: struct(names) }) },
                ],
            },
        ],
        actionTypes: [
            {
                name: "consume",
                displayName: "Consume",
                parameters: [
                    { name: "entries", displayName: "Entries", type: o.list({ elementType: struct(names) }) },
                ],
                logic: [],
                returnType: struct(names),
            },
        ],
        queryFunctionTypes: [
            {
                name: "lookup",
                displayName: "Lookup",
                parameters: [{ name: "pair", displayName: "Pair", type: struct(names) }],
                returnType: o.list({ elementType: struct(names) }),
            },
        ],
    });
    const ordered = withStruct(["count", "item"]);
    const reversed = withStruct(["item", "count"]);
    expect(ontologyDefinitionSignature(reversed)).toBe(ontologyDefinitionSignature(ordered));
    expect(ontologyDefinitionContractSignature(reversed)).toBe(ontologyDefinitionContractSignature(ordered));
    // Only the order is ignored: a renamed field is a different definition.
    expect(ontologyDefinitionSignature(withStruct(["count", "product"]))).not.toBe(
        ontologyDefinitionSignature(ordered)
    );
    // Literal values keep their order.
    const literal = (value: unknown): OntologyIR => ({
        ...definition,
        actionTypes: [
            {
                name: "consume",
                displayName: "Consume",
                parameters: [
                    {
                        name: "entries",
                        displayName: "Entries",
                        type: o.list({ elementType: struct(["count", "item"]) }),
                        defaultValue: o.Expression.literal({ value }),
                    },
                ],
                logic: [],
            },
        ],
    });
    expect(ontologyDefinitionSignature(literal([{ item: "a" }, { item: "b" }]))).not.toBe(
        ontologyDefinitionSignature(literal([{ item: "b" }, { item: "a" }]))
    );
});

test("definition identity preserves typed literal values and meaningful array order", () => {
    const withValue = (value: unknown): OntologyIR => ({
        ...definition,
        actionTypes: [
            {
                name: "test",
                displayName: "Test",
                parameters: [
                    {
                        name: "input",
                        displayName: "Input",
                        type: o.optional({ type: o.timestamp({}) }),
                        defaultValue: o.Expression.literal({ value }),
                    },
                ],
                logic: [],
            },
        ],
    });
    const instant = Temporal.Instant.from("2026-10-28T00:00:00Z");
    expect(ontologyDefinitionSignature(withValue(instant))).not.toBe(
        ontologyDefinitionSignature(withValue(String(instant)))
    );
    expect(ontologyDefinitionSignature(withValue([1, 2]))).not.toBe(
        ontologyDefinitionSignature(withValue([2, 1]))
    );
});

const decorated = (label: string): OntologyIR => ({
    ...definition,
    displayName: label,
    description: label,
    types: [
        {
            name: "Details",
            description: label,
            type: o.struct({
                fields: [
                    {
                        name: "state",
                        displayName: label,
                        description: label,
                        type: o.string({
                            suggestions: [{ value: label, label }],
                            constraint: o.StringConstraint.enum({ options: [{ value: "open", label }] }),
                        }),
                    },
                ],
            }),
        },
    ],
    objectTypes: [
        {
            name: "Item",
            displayName: label,
            pluralDisplayName: label,
            primaryKey: "id",
            description: label,
            title: label === "Old" ? "id" : "details",
            color: label,
            icon: { name: label === "Old" ? "document" : "folder" },
            properties: [
                { name: "id", displayName: label, description: label, type: o.string({}) },
                { name: "details", displayName: label, type: o.ref({ name: "Details" }) },
            ],
        },
    ],
    linkTypes: [
        {
            id: "related",
            source: { objectType: "Item", name: "children", displayName: label },
            target: { objectType: "Item", name: "parent", displayName: label },
            foreignKey: "id",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "write",
            displayName: label,
            description: label,
            parameters: [
                {
                    name: "input",
                    displayName: label,
                    description: label,
                    type: o.string({}),
                    defaultValue: o.Expression.literal({ value: { title: "data", description: "data" } }),
                },
            ],
            logic: [],
            returnType: o.struct({ fields: [{ name: "result", displayName: label, type: o.boolean({}) }] }),
        },
    ],
    queryFunctionTypes: [
        {
            name: "read",
            displayName: label,
            description: label,
            parameters: [{ name: "input", displayName: label, type: o.string({}) }],
            returnType: o.list({
                elementType: o.struct({
                    fields: [{ name: "value", displayName: label, type: o.string({}) }],
                }),
            }),
        },
    ],
    context: { type: o.struct({ fields: [{ name: "user", displayName: label, type: o.string({}) }] }) },
    policy: { objects: { inputs: [{ name: "input", displayName: label, type: o.string({}) }], select: [] } },
});

test("contract identity ignores presentation only on explicitly known definition nodes", () => {
    expect(ontologyDefinitionSignature(decorated("Old"))).not.toBe(
        ontologyDefinitionSignature(decorated("New"))
    );
    expect(ontologyDefinitionContractSignature(decorated("Old"))).toBe(
        ontologyDefinitionContractSignature(decorated("New"))
    );
});

test("contract identity preserves property types, enum values, provider metadata and policy", () => {
    const original = decorated("Old");
    const signature = ontologyDefinitionContractSignature(original);
    for (const changed of [
        {
            ...original,
            objectTypes: original.objectTypes.map((object) => ({ ...object, primaryKey: "details" })),
        },
        { ...original, types: [{ ...original.types[0]!, type: o.integer({}) }] },
        {
            ...original,
            types: [
                {
                    ...original.types[0]!,
                    type: o.string({
                        constraint: o.StringConstraint.enum({ options: [{ value: "closed", label: "Old" }] }),
                    }),
                },
            ],
        },
        {
            ...original,
            types: [{ ...original.types[0]!, type: o.attachment({ meta: { description: "provider" } }) }],
        },
        {
            ...original,
            policy: {
                objects: {
                    select: [
                        o.QuerySelection.field({
                            name: "title",
                            expression: o.Expression.literal({ value: "allowed" }),
                        }),
                    ],
                },
            },
        },
    ] satisfies OntologyIR[])
        expect(ontologyDefinitionContractSignature(changed)).not.toBe(signature);
});

const withLiteral = (value: unknown): OntologyIR => ({
    ...definition,
    actionTypes: [
        {
            name: "write",
            displayName: "Write",
            parameters: [
                {
                    name: "input",
                    displayName: "Input",
                    type: o.string({}),
                    defaultValue: o.Expression.literal({ value }),
                },
            ],
            logic: [],
        },
    ],
});
it.effect.prop(
    "metadata-named literal properties remain contract-significant at arbitrary nested paths",
    [Arbitrary.schema(Schema.Array(Schema.String).check(Schema.isMaxLength(8)))],
    ([path]) =>
        Effect.try(() => {
            const nested = (description: string) =>
                path.reduce<unknown>((value, key) => ({ [key]: value }), {
                    title: "same",
                    color: "same",
                    description,
                });
            expect(ontologyDefinitionContractSignature(withLiteral(nested("a")))).not.toBe(
                ontologyDefinitionContractSignature(withLiteral(nested("b")))
            );
        }),
    { arbitrary: { runs: 50, seed: "definition-contract-literals-v1" } }
);

test("signatures are computed once per definition object", () => {
    const original = decorated("Cached");
    let reads = 0;
    const counted = { ...original };
    Object.defineProperty(counted, "objectTypes", {
        enumerable: true,
        get: () => {
            reads++;
            return original.objectTypes;
        },
    });
    const signature = ontologyDefinitionSignature(counted);
    const contract = ontologyDefinitionContractSignature(counted);
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);
    expect(ontologyDefinitionSignature(counted)).toBe(signature);
    expect(ontologyDefinitionContractSignature(counted)).toBe(contract);
    expect(reads).toBe(afterFirst);
    // Equal definitions in other objects still produce the same identities.
    expect(ontologyDefinitionSignature(structuredClone(original))).toBe(signature);
    expect(ontologyDefinitionContractSignature(structuredClone(original))).toBe(contract);
});

test("list size constraints are definition- and contract-significant; absent sizes are unchanged", () => {
    const withList = (size?: { min?: number; max?: number }): OntologyIR => ({
        ...definition,
        actionTypes: [
            {
                name: "tag",
                displayName: "Tag",
                parameters: [
                    {
                        name: "tags",
                        displayName: "Tags",
                        type: o.list({ elementType: o.string({}), ...(size && { size }) }),
                    },
                ],
                logic: [],
            },
        ],
    });
    // Persisted definitions without a size decode without gaining a size key.
    const decoded = Schema.decodeUnknownSync(OntologyIRSchema)(withList());
    const list = decoded.actionTypes[0]!.parameters[0]!.type;
    expect(list.kind === "list" && "size" in list.value).toBe(false);
    expect(ontologyDefinitionSignature(withList())).toMatchInlineSnapshot(
        `"{"version":2,"value":{"tag":"object","value":[["actionTypes",{"tag":"array","value":[{"tag":"object","value":[["displayName","Tag"],["logic",{"tag":"array","value":[]}],["name","tag"],["parameters",{"tag":"array","value":[{"tag":"object","value":[["displayName","Tags"],["name","tags"],["type",{"tag":"object","value":[["kind","list"],["value",{"tag":"object","value":[["elementType",{"tag":"object","value":[["kind","string"],["value",{"tag":"object","value":[]}]]}]]}]]}]]}]}]]}]}],["linkTypes",{"tag":"array","value":[]}],["objectTypes",{"tag":"array","value":[]}],["queryFunctionTypes",{"tag":"array","value":[]}],["types",{"tag":"array","value":[]}]]}}"`
    );

    for (const signature of [ontologyDefinitionSignature, ontologyDefinitionContractSignature]) {
        const unsized = signature(withList());
        expect(signature(structuredClone(withList()))).toBe(unsized);
        expect(signature(withList({ min: 1, max: 3 }))).toBe(signature(withList({ max: 3, min: 1 })));
        expect(signature(withList({ min: 1 }))).not.toBe(unsized);
        expect(signature(withList({ min: 1 }))).not.toBe(signature(withList({ max: 1 })));
        expect(signature(withList({ min: 1, max: 3 }))).not.toBe(signature(withList({ min: 1, max: 4 })));
    }
});
