import { it } from "@effect/vitest";
import { schema as s, Type, Expression, StringConstraint, QuerySelection } from "@party-stack/ontology-spec";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { Arbitrary, Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vite-plus/test";
import {
    ontologyDefinitionContractSignature,
    ontologyDefinitionSignature,
    ontologyDefinitionSignatures,
} from "./definition.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const definition: OntologyIR = {
    objectTypes: [],
    actionTypes: [],
    linkTypes: [],
    functions: [],
    types: [],
};

test("contract and revision signatures distinguish identical schemas from different ontologies", () => {
    const a = { ...definition, id: "example.a" };
    const b = { ...definition, id: "example.b" };
    for (const signature of [ontologyDefinitionSignature, ontologyDefinitionContractSignature]) {
        expect(signature(a)).not.toBe(signature(b));
        expect(signature(a)).not.toBe(signature(definition));
        expect(signature({ ...definition, id: undefined })).toBe(signature(definition));
    }
});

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
            type: Type.string({}),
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
                properties: [{ name: "id", displayName: "id", type: Type.string({}) }],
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

test("definition identity ignores the order of action and function parameters", () => {
    const parameters = (names: string[]) =>
        names.map((name) => ({ name, displayName: name, type: Type.string({}) }));
    const withParameters = (names: string[]): OntologyIR => ({
        ...definition,
        actionTypes: [{ name: "submit", displayName: "Submit", parameters: parameters(names) }],
        functions: [
            {
                name: "lookup",
                displayName: "Lookup",
                parameters: parameters(names),
                returnType: Type.string({}),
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
        Type.struct({ fields: names.map((name) => ({ name, displayName: name, type: Type.string({}) })) });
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
                    { name: "id", displayName: "Id", type: Type.string({}) },
                    { name: "pair", displayName: "Pair", type: Type.optional({ type: struct(names) }) },
                ],
            },
        ],
        actionTypes: [
            {
                name: "consume",
                displayName: "Consume",
                parameters: [
                    {
                        name: "entries",
                        displayName: "Entries",
                        type: Type.list({ elementType: struct(names) }),
                    },
                ],

                returnType: struct(names),
            },
        ],
        functions: [
            {
                name: "lookup",
                displayName: "Lookup",
                parameters: [{ name: "pair", displayName: "Pair", type: struct(names) }],
                returnType: Type.list({ elementType: struct(names) }),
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
                        type: Type.list({ elementType: struct(["count", "item"]) }),
                        defaultValue: Expression.literal({ value }),
                    },
                ],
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
                        type: Type.optional({ type: Type.timestamp({}) }),
                        defaultValue: Expression.literal({ value }),
                    },
                ],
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
            type: Type.struct({
                fields: [
                    {
                        name: "state",
                        displayName: label,
                        description: label,
                        type: Type.string({
                            suggestions: [{ value: label, label }],
                            constraint: StringConstraint.enum({ options: [{ value: "open", label }] }),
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
                { name: "id", displayName: label, description: label, type: Type.string({}) },
                { name: "details", displayName: label, type: Type.reference({ name: "Details" }) },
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
                    type: Type.string({}),
                    defaultValue: Expression.literal({ value: { title: "data", description: "data" } }),
                },
            ],

            returnType: Type.struct({
                fields: [{ name: "result", displayName: label, type: Type.boolean({}) }],
            }),
        },
    ],
    functions: [
        {
            name: "read",
            displayName: label,
            description: label,
            parameters: [{ name: "input", displayName: label, type: Type.string({}) }],
            returnType: Type.list({
                elementType: Type.struct({
                    fields: [{ name: "value", displayName: label, type: Type.string({}) }],
                }),
            }),
        },
    ],
    context: {
        type: Type.struct({ fields: [{ name: "region", displayName: label, type: Type.string({}) }] }),
    },
    policy: {
        objects: { inputs: [{ name: "input", displayName: label, type: Type.string({}) }], select: [] },
    },
});

test("contract identity ignores presentation only on explicitly known definition nodes", () => {
    expect(ontologyDefinitionSignature(decorated("Old"))).not.toBe(
        ontologyDefinitionSignature(decorated("New"))
    );
    expect(ontologyDefinitionContractSignature(decorated("Old"))).toBe(
        ontologyDefinitionContractSignature(decorated("New"))
    );
});

test("a compiled action matches a published prediction without collapsing implementation identity", () => {
    const make = (value: string, predict?: string) =>
        s.ontology({
            objectTypes: {
                Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), text: s.string() } }),
            },
            actionTypes: ({ createObject }) => ({
                post: s.actionType({
                    parameters: { id: s.string() },
                    program: ({ id }) => [createObject("Note", { id, text: value })],
                    prediction:
                        predict === undefined
                            ? undefined
                            : ({ id }) => [createObject("Note", { id, text: predict })],
                }),
            }),
        });
    const client = make("queued");
    const { program, ...contract } = client.actionTypes[0]!;
    const projected = { ...client, actionTypes: [{ ...contract, prediction: program }] };
    const authority = make("accepted", "queued");
    const signature = ontologyDefinitionContractSignature(client);
    expect(ontologyDefinitionContractSignature(projected)).toBe(signature);
    expect(ontologyDefinitionContractSignature(authority)).toBe(signature);
    expect(ontologyDefinitionContractSignature(make("accepted"))).not.toBe(signature);
    expect(ontologyDefinitionSignature(client)).not.toBe(ontologyDefinitionSignature(authority));
});

test("contract identity preserves property types, enum values, provider metadata and policy", () => {
    const original = decorated("Old");
    const signature = ontologyDefinitionContractSignature(original);
    for (const changed of [
        {
            ...original,
            objectTypes: original.objectTypes.map((object) => ({ ...object, primaryKey: "details" })),
        },
        { ...original, types: [{ ...original.types[0]!, type: Type.integer({}) }] },
        {
            ...original,
            types: [
                {
                    ...original.types[0]!,
                    type: Type.string({
                        constraint: StringConstraint.enum({ options: [{ value: "closed", label: "Old" }] }),
                    }),
                },
            ],
        },
        {
            ...original,
            types: [{ ...original.types[0]!, type: Type.attachment({ meta: { description: "provider" } }) }],
        },
        {
            ...original,
            policy: {
                objects: {
                    select: [
                        QuerySelection.field({
                            name: "title",
                            expression: Expression.literal({ value: "allowed" }),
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
                    type: Type.string({}),
                    defaultValue: Expression.literal({ value }),
                },
            ],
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

test("replica setup normalizes a definition once and shares the two identities with separate callers", () => {
    const ir = decorated("Paired");
    let reads = 0;
    const counted = () => ({
        ...ir,
        get objectTypes() {
            reads++;
            return ir.objectTypes;
        },
    });
    const signature = ontologyDefinitionSignature(counted());
    const once = reads;
    expect(once).toBeGreaterThan(0);
    const contractSignature = ontologyDefinitionContractSignature(structuredClone(ir));
    const source = counted();
    expect(ontologyDefinitionSignatures(source)).toEqual({ signature, contractSignature });
    expect(ontologyDefinitionSignature(source)).toBe(signature);
    expect(ontologyDefinitionContractSignature(source)).toBe(contractSignature);
    expect(ontologyDefinitionSignatures(source)).toEqual({ signature, contractSignature });
    expect(reads).toBe(2 * once);
});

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
