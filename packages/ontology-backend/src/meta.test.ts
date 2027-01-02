import { Type, Expression, ObjectEdit, type OntologyIR } from "@party-stack/ontology-spec";
import blog from "@party-stack/ontology-spec/examples/blog";
import metaOntology from "@party-stack/ontology-spec/meta";
import { ontologyDefinitionHash } from "@party-stack/ontology-storage";
import { Effect, Queue, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { loadDefinition, makeMetadataBackend, pull } from "./meta.js";
import { objectExecutor, objectDocument, makeOntologyBackend } from "./query.js";
import { objectSubset } from "./subset.js";

const ir: OntologyIR = {
    displayName: "Native metadata",
    context: { type: Type.reference({ name: "Identity" }) },
    types: [
        {
            name: "Identity",
            type: Type.struct({ fields: [{ name: "tenant", displayName: "Tenant", type: Type.string({}) }] }),
        },
        { name: "Return", type: Type.reference({ name: "Leaf" }) },
        { name: "Leaf", type: Type.string({}) },
    ],
    objectTypes: [],
    linkTypes: [],
    functions: [],
    actionTypes: [
        {
            name: "begin",
            displayName: "Begin",
            parameters: [],

            returnType: Type.reference({ name: "Return" }),
        },
    ],
};
const named: OntologyIR = {
    ...ir,
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "Id", type: Type.string({}) }],
        },
    ],
    functions: [
        {
            name: "echo",
            displayName: "Echo",
            parameters: [],
            returnType: Type.string({}),
        },
    ],
};

test("runtime definition loading includes all entity kinds and their type dependencies", async () => {
    const actual = await Effect.runPromise(loadDefinition(makeMetadataBackend(named)));
    expect(actual.objectTypes.map((type) => type.name)).toEqual(["Item"]);
    expect(actual.actionTypes.map((type) => type.name)).toEqual(["begin"]);
    expect(actual.functions.map((type) => type.name)).toEqual(["echo"]);
    expect(actual.types.map((type) => type.name).sort()).toEqual(["Identity", "Leaf", "Return"]);
    expect(actual.context).toEqual(named.context);
});

test("a partial pull hides unselected lifecycle actions and projects an omitted directory to its key", async () => {
    const definition: OntologyIR = {
        ...named,
        objectTypes: [{ ...named.objectTypes[0]!, lifecycle: { create: "begin" } }],
        user: Type.optional(Type.objectReference({ objectType: "Item" })),
    };
    const backend = makeMetadataBackend(definition);
    const items = await Effect.runPromise(pull(backend, { actionTypeNames: [], includeOmitted: true }));
    expect(items.omitted).toEqual([]);
    expect(items.ontology.objectTypes[0]?.lifecycle).toEqual({});
    expect(items.ontology.user).toEqual(definition.user);
    const hidden = await Effect.runPromise(pull(backend, { objectTypeNames: [] }));
    expect(hidden.objectTypes).toEqual([]);
    expect(hidden.user).toEqual(Type.optional(Type.string({})));
});

test.each([
    ["objectTypeNames", "MissingObject", "object types"],
    ["actionTypeNames", "MissingAction", "action types"],
    ["functionNames", "MissingQuery", "functions"],
] as const)(
    "pull rejects an omitted requested %s before dependencies or an app transform",
    async (option, name, kind) => {
        const backend = makeMetadataBackend(named);
        let queries = 0;
        let transformed = false;
        const options = {
            objectTypeNames: ["Item"],
            actionTypeNames: ["begin"],
            functionNames: ["echo"],
        };
        options[option].push(name);
        const result = await Effect.runPromise(
            pull(
                {
                    execute: (request) => {
                        queries++;
                        return backend.execute(request);
                    },
                },
                {
                    ...options,
                    transform: (ontology) => {
                        transformed = true;
                        return ontology;
                    },
                }
            ).pipe(Effect.result)
        );
        expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
                operation: "metadata.pull",
                kind: "InvalidResponse",
                retryable: false,
                message: `Missing requested metadata ${kind}: ${name}.`,
            },
        });
        expect(queries).toBe(1);
        expect(transformed).toBe(false);
    }
);

test("pull accepts duplicate requested names without requiring duplicate definitions", async () => {
    const result = await Effect.runPromise(
        pull(makeMetadataBackend(named), {
            objectTypeNames: ["Item", "Item"],
            actionTypeNames: ["begin", "begin"],
            functionNames: ["echo", "echo"],
        })
    );
    expect(result.objectTypes.map((type) => type.name)).toEqual(["Item"]);
    expect(result.actionTypes.map((type) => type.name)).toEqual(["begin"]);
    expect(result.functions.map((type) => type.name)).toEqual(["echo"]);
});

test("pull accepts a legitimate empty selection", async () => {
    const empty: OntologyIR = {
        types: [],
        objectTypes: [],
        linkTypes: [],
        actionTypes: [],
        functions: [],
    };
    const result = await Effect.runPromise(
        pull(makeMetadataBackend(empty), {
            objectTypeNames: [],
            actionTypeNames: [],
            functionNames: [],
        })
    );
    expect(result).toEqual(empty);
});

test("native pull needs no replica and includes transitive context and action result types", async () => {
    const result = await Effect.runPromise(
        pull(makeMetadataBackend({ ...ir, id: "sample.items" }), {
            objectTypeNames: [],
            actionTypeNames: ["begin"],
            functionNames: [],
        })
    );
    expect(result.context).toEqual(ir.context);
    expect(result.id).toBe("sample.items");
    expect(result.displayName).toBe(ir.displayName);
    expect(result.actionTypes[0]?.returnType).toEqual(ir.actionTypes[0]?.returnType);
    expect(new Set(result.types.map((type) => type.name))).toEqual(new Set(["Identity", "Return", "Leaf"]));
});

test("native pull rejects incomplete metadata and missing descriptors as typed errors", async () => {
    const backend = makeMetadataBackend(ir);
    for (const loadSubset of [
        () => Effect.succeed({ rows: [], complete: false }),
        () => Effect.succeed({ rows: [], complete: true }),
    ]) {
        const result = await Effect.runPromise(
            pull(makeOntologyBackend({ ...backend, ir: metaOntology, execute: objectExecutor(loadSubset) }), {
                objectTypeNames: [],
                actionTypeNames: [],
                functionNames: [],
            }).pipe(Effect.result)
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidResponse" } });
    }
});

test("pull validates after an app transform and rejects invalid transformed definitions", async () => {
    const backend = makeMetadataBackend({
        ...ir,
        types: [],
        actionTypes: [],
        context: {
            type: Type.struct({
                fields: [
                    {
                        name: "actor",
                        displayName: "Actor",
                        type: Type.objectReference({ objectType: "User" }),
                    },
                ],
            }),
        },
    });
    const options = { objectTypeNames: [], actionTypeNames: [], functionNames: [] };
    const result = await Effect.runPromise(
        pull(backend, {
            ...options,
            transform: async (pulled) => ({ ...pulled, context: ir.context, types: ir.types }),
        })
    );
    expect(result.context).toEqual(ir.context);
    expect(result.types).toEqual(ir.types);
    const invalid = await Effect.runPromise(
        pull(backend, {
            ...options,
            transform: (pulled) => ({ ...pulled, context: ir.context }),
        }).pipe(Effect.result)
    );
    expect(invalid).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidConfiguration" } });
});

test("pull omits definitions the IR cannot represent and reports them, instead of failing the Ontology", async () => {
    const withPrefill: OntologyIR = {
        types: [],
        linkTypes: [],
        functions: [],
        objectTypes: [
            {
                name: "Facility",
                displayName: "Facility",
                pluralDisplayName: "Facilities",
                primaryKey: "id",
                properties: [
                    { name: "id", displayName: "ID", type: Type.string({}) },
                    {
                        name: "coordinates",
                        displayName: "Coordinates",
                        type: Type.optional({ type: Type.geopoint({}) }),
                    },
                ],
            },
        ],
        actionTypes: [
            {
                name: "editFacility",
                displayName: "Edit Facility",
                parameters: [
                    {
                        name: "facility",
                        displayName: "Facility",
                        type: Type.objectReference({ objectType: "Facility" }),
                    },
                    {
                        name: "coordinates",
                        displayName: "Coordinates",
                        type: Type.string({}),
                        defaultValue: Expression.getAt({
                            source: Expression.lookup({
                                reference: Expression.inputReference({ name: "facility" }),
                            }),
                            path: ["coordinates"],
                        }),
                    },
                ],
            },
        ],
    };

    const result = await Effect.runPromise(pull(makeMetadataBackend(withPrefill), { includeOmitted: true }));

    expect(result.ontology.actionTypes[0]?.parameters[1]).toEqual({
        name: "coordinates",
        displayName: "Coordinates",
        type: Type.string({}),
    });
    expect(result.omitted).toMatchObject([
        { kind: "defaultValue", section: "actionTypes", name: "editFacility", parameter: "coordinates" },
    ]);

    // Writing that string into the geopoint property is not representable either: the action goes.
    const withWrite: OntologyIR = {
        ...withPrefill,
        actionTypes: withPrefill.actionTypes.map((action) => ({
            ...action,
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "facility" },
                        values: [
                            {
                                property: ["coordinates"],
                                value: Expression.inputReference({ name: "coordinates" }),
                            },
                        ],
                    }),
                ],
            },
        })),
    };
    const dropped = await Effect.runPromise(pull(makeMetadataBackend(withWrite), { includeOmitted: true }));
    expect(dropped.ontology.actionTypes).toEqual([]);
    expect(dropped.ontology.objectTypes.map((type) => type.name)).toEqual(["Facility"]);
    expect(dropped.omitted).toMatchObject([
        {
            kind: "definition",
            section: "actionTypes",
            name: "editFacility",
            issues: expect.arrayContaining([expect.objectContaining({ code: "IncompatibleAssignment" })]),
        },
    ]);
});

test("a metadata backend reports a replaced definition to its watches", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const replaced = yield* Queue.unbounded<void>();
                const backend = makeMetadataBackend(named, { replaced: Stream.fromQueue(replaced) });
                const watch = yield* backend.watch!(objectDocument(objectSubset("ObjectType")))!;
                const events = yield* Queue.unbounded<unknown>();
                yield* watch.pipe(
                    Stream.runForEach((event) => Queue.offer(events, event)),
                    Effect.forkScoped
                );
                yield* Queue.offer(replaced, undefined);
                expect(yield* Queue.take(events)).toBe("reset");
                expect(makeMetadataBackend(named).watch).toBeUndefined();
            })
        )
    );
});

test("a definition read back from its metadata has the same hash", async () => {
    const definitions = [
        ir,
        blog,
        { ...named, objectTypes: named.objectTypes.map((type) => ({ ...type, id: "provider-item" })) },
        // Literal values keep their type through the metadata rows (a cloned Temporal date
        // would read back as an empty object).
        {
            ...ir,
            actionTypes: [
                {
                    name: "submit",
                    displayName: "Submit",
                    parameters: [
                        {
                            name: "submitted",
                            displayName: "Submitted",
                            type: Type.date({}),
                            defaultValue: {
                                kind: "literal",
                                value: { value: Temporal.PlainDate.from("2025-11-20") },
                            },
                        },
                    ],
                },
            ],
        } satisfies OntologyIR,
    ];
    for (const definition of definitions) {
        const pulled = await Effect.runPromise(pull(makeMetadataBackend(definition)));
        expect(await Effect.runPromise(ontologyDefinitionHash(pulled))).toBe(
            await Effect.runPromise(ontologyDefinitionHash(definition))
        );
    }
});

const release = { id: "release-1", generation: 1 };
const predicted: OntologyIR = {
    ...ir,
    actionTypes: ["begin", "finish"].map((name) => ({
        ...ir.actionTypes[0]!,
        name,
        prediction: { kind: "atomic", edits: [] },
    })),
};

test("metadata fetches only selected portable artifacts and omits server implementations", async () => {
    const backend = makeMetadataBackend(
        {
            ...predicted,
            actionTypes: predicted.actionTypes.map((action) => ({
                ...action,
                program: { kind: "atomic", edits: [] },
            })),
        },
        { release }
    );
    const responses: Record<string, unknown>[] = [];
    const load = (names: string[]) =>
        Effect.runPromise(
            pull(
                {
                    execute: (request) =>
                        backend.execute(request).pipe(
                            Effect.tap(({ data }) =>
                                Effect.sync(() => {
                                    responses.push(data);
                                })
                            )
                        ),
                },
                { actionTypeNames: names }
            )
        );
    await load([]);
    expect(responses).toHaveLength(1);
    expect(responses[0]?.descriptors).toMatchObject([
        { release: { ...release, predictions: [{ actionTypeId: "begin" }, { actionTypeId: "finish" }] } },
    ]);
    responses.length = 0;
    expect((await load(["finish"])).actionTypes).toEqual([predicted.actionTypes[1]]);
    expect(responses).toHaveLength(2);
    expect(JSON.stringify(responses[0]?.actionTypes)).not.toMatch(/"(prediction|program)"/);
    expect(responses[1]?.predictions).toHaveLength(1);
    expect(responses[1]?.predictions).toMatchObject([{ program: predicted.actionTypes[1]!.prediction }]);
});

test("missing, substituted, duplicated and stale prediction data fail closed before transforms", async () => {
    const backend = makeMetadataBackend(predicted, { release });
    for (const corruption of ["missing", "changed", "duplicate", "old-shape", "injected", "wrong-action"]) {
        let transformed = false;
        const result = await Effect.runPromise(
            pull(
                {
                    execute: (request) =>
                        backend.execute(request).pipe(
                            Effect.map((response) => {
                                const data = { ...response.data };
                                if (Array.isArray(data.predictions)) {
                                    const [first, second] = data.predictions;
                                    if (corruption === "missing") data.predictions = [first];
                                    if (corruption === "changed")
                                        data.predictions = [
                                            { ...first, program: { kind: "atomic", edits: [{}] } },
                                            second,
                                        ];
                                    if (corruption === "duplicate") data.predictions = [first, first];
                                }
                                if (Array.isArray(data.descriptors) && corruption === "wrong-action") {
                                    const [{ release, ...descriptor }] = data.descriptors;
                                    const [a, b] = release.predictions;
                                    data.descriptors = [
                                        {
                                            ...descriptor,
                                            release: {
                                                ...release,
                                                predictions: [
                                                    { ...a, artifact: b.artifact },
                                                    { ...b, artifact: a.artifact },
                                                ],
                                            },
                                        },
                                    ];
                                }
                                if (Array.isArray(data.actionTypes)) {
                                    const [a, b] = data.actionTypes;
                                    if (corruption === "old-shape")
                                        data.actionTypes = [
                                            {
                                                ...a,
                                                parameters: [{ name: "x", id: "x", type: Type.string({}) }],
                                            },
                                            b,
                                        ];
                                    if (corruption === "injected")
                                        data.actionTypes = [
                                            { ...a, prediction: { kind: "atomic", edits: [] } },
                                            b,
                                        ];
                                }
                                return { ...response, data };
                            })
                        ),
                },
                {
                    transform: (definition) => {
                        transformed = true;
                        return definition;
                    },
                }
            ).pipe(Effect.result)
        );
        expect(result, corruption).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidResponse" } });
        expect(transformed).toBe(false);
    }
});
