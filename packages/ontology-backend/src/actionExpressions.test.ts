import { it } from "@effect/vitest";
import {
    Type,
    Expression as IRExpression,
    ObjectEdit,
    recordExpression,
    validate,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { moduleInput } from "@party-stack/ontology-spec/utils";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Arbitrary, Effect, Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { actionExpressions, executeAction, resolveReadActionParameters } from "./actions.js";
import { BackendError } from "./errors.js";
import { readObjects, executeQuery } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
import type { OwnedTransaction } from "./owned.js";
import type { Expression, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

const p = (name: string, type: TypeDef) => ({ name, displayName: name, type });
const inputs = [p("n", Type.double({})), p("text", Type.string({})), p("flag", Type.boolean({}))];
const definition = (): OntologyIR => ({
    types: [],
    objectTypes: [],
    linkTypes: [],
    functions: [],
    actionTypes: [{ name: "test", displayName: "Test", parameters: [...inputs] }],
});
const noIO: OwnedTransaction = {
    get: () => Effect.die("Unexpected lookup"),
    loadSubset: () => Effect.die("Unexpected scan"),
    put: () => Effect.die("Unexpected write"),
    patch: () => Effect.die("Unexpected patch"),
    delete: () => Effect.die("Unexpected deletion"),
};
const evaluate = (expression: Expression, ir = definition()) =>
    actionExpressions({
        ir,
        tx: noIO,
        request: { id: "test", name: "test", parameters: { n: 3, text: "Alpha", flag: true } },
    }).evaluate(expression);

test.each([
    [q.add(q.input("n"), q.literal(2)), 5],
    [q.subtract(q.input("n"), q.literal(2)), 1],
    [q.multiply(q.input("n"), q.literal(2)), 6],
    [q.divide(q.input("n"), q.literal(2)), 1.5],
    [q.eq(q.literal([1, { x: "y" }]), q.literal([1, { x: "y" }])), true],
    [q.ne(q.literal(null), q.literal(undefined)), true],
    [q.lt(q.input("n"), q.literal(4)), true],
    [q.lte(q.input("n"), q.literal(3)), true],
    [q.gt(q.input("n"), q.literal(2)), true],
    [q.gte(q.input("n"), q.literal(4)), false],
    [q.lt(q.literal(false), q.input("flag")), true],
    [q.lte(q.input("flag"), q.literal(false)), false],
    [q.gt(q.input("flag"), q.literal(false)), true],
    [q.gte(q.input("flag"), q.literal(true)), true],
    [q.inArray(q.input("n"), q.literal([2, 3])), true],
    [q.contains(q.literal(["Alpha", "Beta"]), q.input("text")), true],
    [q.like(q.input("text"), q.literal("A_ph%")), true],
    [q.ilike(q.input("text"), q.literal("a%")), true],
    [q.concat(q.input("text"), q.literal("!")), "Alpha!"],
    [q.not(q.input("flag")), false],
    [q.coalesce(q.literal(undefined), q.literal(null), q.input("text")), "Alpha"],
    [q.coalesce(q.literal(undefined), q.literal(null)), undefined],
] as const)("actions execute shared scalar operator %#", async (expression, expected) => {
    expect(await Effect.runPromise(evaluate(expression))).toEqual(expected);
});

it.effect.prop(
    "actions and planned and reference reads agree on dynamically indexed lists",
    [Schema.Array(Schema.String), Schema.Int.check(Schema.isBetween({ minimum: -2, maximum: 12 }))],
    ([values, index], { expect }) =>
        Effect.gen(function* () {
            const ir = definition();
            const parameters = [p("values", Type.list(Type.string())), p("index", Type.integer())];
            ir.actionTypes[0]!.parameters = parameters;
            const read = q.elementAt(q.input("values"), q.input("index"));
            const args = { values, index };
            const expected = values[index];
            const action = actionExpressions({
                ir,
                tx: noIO,
                request: { id: "read", name: "test", parameters: args },
            });
            expect(yield* action.evaluate(read)).toBe(expected);
            for (const strategy of ["planned", "reference"] as const) {
                const result = yield* executeQuery(
                    { inputs: parameters, select: [q.selectField("item", read)] },
                    {
                        reader: { ir, loadSubset: (type, scan) => noIO.loadSubset(type, scan) },
                        inputs: args,
                        strategy,
                    }
                );
                expect(result.value.item).toBe(expected);
            }
        }),
    { arbitrary: { runs: 50 } }
);

const pin = { name: "editor", release: "r1", generation: 1 };
const exportRef = (
    ontology: string,
    instance = 0,
    provider: Expression = q.literal(pin),
    serial: Expression = IRExpression.uuid()
) =>
    IRExpression.createOntology({
        ontology,
        instance,
        inputs: recordExpression({ serial, [moduleInput(ontology)]: provider }),
    });

it.effect(
    "each map position evaluates inputs once across export projections, including nested maps",
    ({ expect }) =>
        Effect.gen(function* () {
            let reads = 0;
            const captures: { ref: OntologyReference; inputs: unknown }[] = [];
            const ir = definition();
            const request = { id: "first", name: "test", parameters: {} };
            const start = (prediction: boolean) =>
                actionExpressions({
                    ir,
                    request,
                    prediction,
                    resolveParameter: () => Effect.sync(() => String(++reads)),
                    tx: {
                        ...noIO,
                        captureOntologyInputs: (ref, inputs) =>
                            Effect.sync(() => {
                                captures.push({ ref, inputs });
                                return undefined;
                            }),
                    },
                });
            const from = (ontology: string, source: Expression = q.literal([["same", "same"], ["same"]])) =>
                IRExpression.map({
                    source,
                    binding: "outer",
                    body: IRExpression.map({
                        source: q.local("outer"),
                        binding: "inner",
                        body: exportRef(
                            ontology,
                            0,
                            q.literal(pin),
                            q.concat(q.input("text"), q.local("inner"), IRExpression.uuid())
                        ),
                    }),
                });
            const rows = (a: ReturnType<typeof start>, ontology: string) =>
                a
                    .evaluate(from(ontology))
                    .pipe(
                        Effect.map((value) => (value as OntologyReference[][]).flat().map((ref) => ref.id))
                    );
            const evaluation = start(false);
            const ids = yield* rows(evaluation, "notes");
            expect(new Set(ids).size).toBe(3);
            expect(yield* rows(evaluation, "archive")).toEqual(ids);
            expect(yield* rows(evaluation, "notes")).toEqual(ids);
            expect(captures).toHaveLength(6);
            expect(reads).toBe(3);
            for (const id of ids) {
                const both = captures.filter(({ ref }) => ref.id === id);
                const serial = (both[0]!.inputs as { serial: string }).serial;
                expect(both.map((item) => item.inputs)).toEqual([
                    { serial, [moduleInput("notes")]: pin },
                    { serial, [moduleInput("archive")]: pin },
                ]);
            }
            const predicted = start(true);
            const optimistic = yield* rows(predicted, "notes");
            expect(new Set(optimistic).size).toBe(3);
            expect(optimistic.every((id) => id.startsWith("optimistic:") && !ids.includes(id))).toBe(true);
            expect(yield* rows(predicted, "archive")).toEqual(optimistic);
            expect(yield* rows(start(true), "archive")).toEqual(optimistic);
            expect(captures).toHaveLength(6);
            expect(
                yield* Effect.isFailure(evaluation.evaluate(from("notes", q.literal([["different"]]))))
            ).toBe(true);
        })
);

it.effect(
    "an instance grants only evaluated exports and rejects missing or substituted provider inputs",
    ({ expect }) =>
        Effect.gen(function* () {
            const ir = definition();
            ir.actionTypes[0]!.returnType = Type.ontologyReference({ ontology: "notes" });
            const evaluation = actionExpressions({
                ir,
                request: { id: "first", name: "test", parameters: {} },
                tx: noIO,
                prediction: true,
            });
            const notes = (yield* evaluation.evaluate(exportRef("notes"))) as OntologyReference;
            const archive = { ontology: "archive", id: notes.id };
            const type = Type.ontologyReference({ ontology: "archive" });
            // Both exports have the same instance ID. A dynamic field must still
            // require a separate grant for each export.
            const dynamic = Type.ontologyReference();
            expect(yield* evaluation.grants!.canWrite(dynamic, notes)).toBe(true);
            expect(yield* evaluation.grants!.canWrite(dynamic, archive)).toBe(false);
            expect(yield* evaluation.grants!.canWrite(type, archive)).toBe(false);
            for (const bad of [
                exportRef("archive", 0, q.literal({ ...pin, generation: 2 })),
                exportRef("notes", 0, q.literal({ ...pin, release: "other" })),
                exportRef("archive", 1, q.literal(null)),
                exportRef("archive", -1),
                IRExpression.createOntology({
                    ontology: "archive",
                    instance: 1,
                    inputs: recordExpression({}),
                }),
            ])
                expect(yield* Effect.isFailure(evaluation.evaluate(bad))).toBe(true);
            expect(yield* evaluation.grants!.canWrite(type, archive)).toBe(false);
            expect(yield* evaluation.evaluate(exportRef("archive"))).toEqual(archive);
            expect(yield* evaluation.grants!.canWrite(type, archive)).toBe(true);
            expect(yield* evaluation.grants!.canWrite(dynamic, archive)).toBe(true);
            expect(yield* evaluation.evaluate(exportRef("notes", 2))).not.toEqual(notes);
        })
);

test("boolean/CASE/coalesce short circuit without evaluating failing branches", async () => {
    const invalid = q.divide(q.literal(1), q.literal(0));
    for (const [expression, expected] of [
        [q.and(q.literal(false), q.eq(invalid, q.literal(0))), false],
        [q.or(q.literal(true), q.eq(invalid, q.literal(0))), true],
        [
            q.caseExpression({
                branches: [
                    { condition: q.literal(false), result: invalid },
                    { condition: q.literal(true), result: q.literal(7) },
                ],
                else: invalid,
            }),
            7,
        ],
        [q.coalesce(q.literal(7), invalid), 7],
    ] as const)
        expect(await Effect.runPromise(evaluate(expression))).toBe(expected);
    expect(await Effect.runPromise(Effect.result(evaluate(invalid)))).toMatchObject({
        _tag: "Failure",
        failure: { kind: "InvalidRequest", message: "Arithmetic produced a nonfinite result." },
    });
});

test("partial defaults stay unresolved until required inputs are known, while selected branches resolve", async () => {
    const ir = definition();
    ir.actionTypes[0]!.parameters.push(
        {
            ...p("total", Type.optional({ type: Type.double({}) })),
            defaultValue: q.add(q.input("n"), q.literal(1)),
        },
        { ...p("fallbackTotal", Type.double({})), defaultValue: q.coalesce(q.input("total"), q.literal(0)) },
        {
            ...p("summary", Type.string({})),
            defaultValue: q.caseExpression({
                branches: [{ condition: q.input("flag"), result: q.input("text") }],
                else: q.literal("Disabled"),
            }),
        }
    );
    const resolve = (parameters: Record<string, unknown>) =>
        Effect.runPromise(
            actionExpressions({ ir, tx: noIO, request: { id: "partial", name: "test", parameters } }).resolve
        );
    expect(await resolve({})).toEqual({});
    expect(await resolve({ flag: false })).toEqual({ flag: false, summary: "Disabled" });
    expect(await resolve({ n: 3, flag: true, text: "Ready" })).toMatchObject({
        total: 4,
        fallbackTotal: 4,
        summary: "Ready",
    });
    const invalid = actionExpressions({
        ir,
        tx: noIO,
        request: { id: "invalid", name: "test", parameters: { n: "bad" } },
    }).resolve;
    expect(await Effect.runPromise(Effect.result(invalid))).toMatchObject({
        _tag: "Failure",
        failure: { kind: "InvalidRequest" },
    });
});

type Env = { n: number; flag: boolean; text: string };
type Numeric = { expression: Expression; run: (env: Env) => number };
const numeric = (depth: number): Arbitrary.Arbitrary<Numeric> =>
    Arbitrary.flatMap(
        Arbitrary.schema(
            depth <= 0
                ? Schema.Literals(["literal", "input"])
                : Schema.Literals(["literal", "input", "add", "subtract", "multiply", "case"])
        ),
        (kind): Arbitrary.Arbitrary<Numeric> => {
            if (kind === "literal")
                return Arbitrary.map(
                    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: -9, maximum: 9 }))),
                    (n): Numeric => ({ expression: q.literal(n), run: () => n })
                );
            if (kind === "input")
                return Arbitrary.Constant<Numeric>({ expression: q.input("n"), run: (env) => env.n });
            return Arbitrary.map(Arbitrary.all([numeric(depth - 1), numeric(depth - 1)]), ([a, b]): Numeric =>
                kind === "case"
                    ? {
                          expression: q.caseExpression({
                              branches: [{ condition: q.input("flag"), result: a.expression }],
                              else: b.expression,
                          }),
                          run: (env) => (env.flag ? a.run(env) : b.run(env)),
                      }
                    : {
                          expression: q[kind](a.expression, b.expression),
                          run: (env) =>
                              kind === "add"
                                  ? a.run(env) + b.run(env)
                                  : kind === "subtract"
                                    ? a.run(env) - b.run(env)
                                    : a.run(env) * b.run(env),
                      }
            );
        }
    );

it.live.prop(
    "generated action defaults and finite queries agree with an independent expression oracle",
    [
        numeric(3),
        Schema.Struct({
            n: Schema.Int.check(Schema.isBetween({ minimum: -10, maximum: 10 })),
            flag: Schema.Boolean,
            text: Schema.String.check(Schema.isMaxLength(8)),
        }),
    ],
    ([tree, env], { expect }) =>
        Effect.gen(function* () {
            const ir = definition();
            ir.actionTypes[0]!.parameters.push({
                ...p("result", Type.double({})),
                defaultValue: tree.expression,
            });
            expect(validate(ir).kind).toBe("ok");
            const expected = tree.run(env);
            const action = actionExpressions({
                ir,
                tx: noIO,
                request: { id: "oracle", name: "test", parameters: env },
            });
            expect((yield* action.resolve).result).toBe(expected);
            for (const strategy of ["planned", "reference"] as const) {
                const result = yield* executeQuery(
                    { inputs, select: [q.selectField("result", tree.expression)] },
                    {
                        reader: { ir, loadSubset: (type, scan) => noIO.loadSubset(type, scan) },
                        inputs: env,
                        strategy,
                    }
                );
                expect(result.value.result).toBe(expected);
            }
        }),
    { arbitrary: { runs: 150 } }
);

test("computed defaults, map bindings and replay UUIDs compose in portable action writes", async () => {
    const ir = definition();
    const uuid = IRExpression.uuid({});
    const id = q.caseExpression({
        branches: [{ condition: q.input("flag"), result: uuid }],
        else: q.literal("disabled"),
    });
    ir.objectTypes = [
        {
            name: "Result",
            displayName: "Result",
            pluralDisplayName: "Results",
            primaryKey: "id",
            properties: [
                p("id", Type.string({})),
                p("title", Type.string({})),
                p("values", Type.list({ elementType: Type.double({}) })),
                p("otherId", Type.string({})),
            ],
        },
    ];
    ir.actionTypes[0]!.parameters.push(
        { ...p("id", Type.string({})), defaultValue: id },
        { ...p("title", Type.string({})), defaultValue: q.concat(q.input("text"), q.literal("!")) }
    );
    ir.actionTypes[0]!.program = {
        kind: "atomic",
        edits: [
            ObjectEdit.createObject({
                objectType: "Result",
                values: [
                    { property: ["id"], value: q.input("id") },
                    { property: ["title"], value: q.input("title") },
                    { property: ["otherId"], value: uuid },
                    {
                        property: ["values"],
                        value: IRExpression.map({
                            source: q.literal([1, 2, 3]),
                            binding: "item",
                            body: q.add(q.local("item"), q.input("n")),
                        }),
                    },
                ],
            }),
        ],
    };
    expect(validate(ir).kind).toBe("ok");
    const writes: Record<string, unknown>[] = [];
    const request = {
        id: "replay",
        name: "test",
        parameters: { n: 3, flag: true, text: "Hello" },
        replay: { seed: "stable", now: "2026-11-03T00:00:00Z" },
    };
    for (let i = 0; i < 2; i++)
        await Effect.runPromise(
            executeAction({
                ir,
                request,
                tx: {
                    ...noIO,
                    get: () => Effect.succeed(undefined),
                    put: (_type, value) =>
                        Effect.sync(() => {
                            writes.push(value);
                        }),
                },
            })
        );
    expect(writes[0]).toEqual(writes[1]);
    expect(writes[0]).toMatchObject({ title: "Hello!", values: [4, 5, 6] });
    expect(writes[0]!.id).not.toBe(writes[0]!.otherId);
});

test("input/context reference paths use the same lookup target in actions and queries", async () => {
    const ir = definition();
    ir.objectTypes = [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [p("id", Type.string({})), p("title", Type.string({}))],
        },
    ];
    ir.types = [
        {
            name: "Selection",
            type: Type.struct({
                fields: [
                    p("project", Type.optional({ type: Type.objectReference({ objectType: "Project" }) })),
                ],
            }),
        },
    ];
    ir.actionTypes[0]!.parameters.push(p("selection", Type.reference({ name: "Selection" })));
    ir.context = {
        type: Type.struct({
            fields: [p("selection", Type.optional({ type: Type.reference({ name: "Selection" }) }))],
        }),
    };
    const row = { id: "p1", title: "Project 1" };
    let gets = 0;
    const tx: OwnedTransaction = {
        ...noIO,
        get: (type, key) =>
            Effect.sync(() => {
                gets++;
                expect([type, key]).toEqual(["Project", "p1"]);
                return row;
            }),
        loadSubset: (_type, scan) => Effect.succeed(evaluateQuery([{ key: "p1", value: row }], scan)),
    };
    const values = { n: 1, text: "", flag: true, selection: { project: "p1" } };
    for (const reference of [
        q.context("selection", "project"),
        IRExpression.getAt({ source: q.input("selection"), path: ["project"] }),
    ]) {
        const expression = IRExpression.getAt({ source: q.lookup(reference), path: ["title"] });
        const context = { selection: { project: "p1" } };
        const action = actionExpressions({
            ir,
            tx,
            context,
            request: { id: "lookup", name: "test", parameters: values },
        });
        expect(await Effect.runPromise(action.evaluate(expression))).toBe("Project 1");
        expect(
            (
                await Effect.runPromise(
                    executeQuery(
                        {
                            inputs: ir.actionTypes[0]!.parameters,
                            select: [q.selectField("value", expression)],
                        },
                        {
                            reader: { ir, loadSubset: (type, scan) => tx.loadSubset(type, scan) },
                            inputs: values,
                            context,
                        }
                    )
                )
            ).value
        ).toEqual({ value: "Project 1" });
    }
    expect(gets).toBe(2);
    expect(
        await Effect.runPromise(
            actionExpressions({
                ir,
                tx,
                context: {},
                request: { id: "empty", name: "test", parameters: values },
            }).evaluate(q.lookup(q.context("selection", "project")))
        )
    ).toBeUndefined();
    expect(gets).toBe(2);
});

test("MAP bindings over an input list of references look each one up in actions and queries", async () => {
    const ir = definition();
    ir.objectTypes = [
        {
            name: "Facility",
            displayName: "Facility",
            pluralDisplayName: "Facilities",
            primaryKey: "id",
            properties: [p("id", Type.string({})), p("code", Type.string({}))],
        },
    ];
    ir.actionTypes[0]!.parameters.push(
        p("facilities", Type.list({ elementType: Type.objectReference({ objectType: "Facility" }) }))
    );
    const rows = new Map([
        ["a1", { id: "a1", code: "F-001" }],
        ["a2", { id: "a2", code: "F-002" }],
    ]);
    const tx: OwnedTransaction = {
        ...noIO,
        get: (type, key) =>
            Effect.sync(() => {
                expect(type).toBe("Facility");
                return rows.get(key as string);
            }),
        loadSubset: (_type, scan) =>
            Effect.succeed(
                evaluateQuery(
                    [...rows].map(([key, value]) => ({ key, value })),
                    scan
                )
            ),
    };
    const expression = IRExpression.map({
        source: q.input("facilities"),
        binding: "facility",
        body: IRExpression.getAt({ source: q.lookup(q.local("facility")), path: ["code"] }),
    });
    const values = { n: 1, text: "", flag: true, facilities: ["a1", "a2"] };
    expect(
        await Effect.runPromise(
            actionExpressions({
                ir,
                tx,
                request: { id: "map", name: "test", parameters: values },
            }).evaluate(expression)
        )
    ).toEqual(["F-001", "F-002"]);
    expect(
        (
            await Effect.runPromise(
                executeQuery(
                    { inputs: ir.actionTypes[0]!.parameters, select: [q.selectField("value", expression)] },
                    {
                        reader: { ir, loadSubset: (type, scan) => tx.loadSubset(type, scan) },
                        inputs: values,
                    }
                )
            )
        ).value
    ).toEqual({ value: ["F-001", "F-002"] });
    // A MAP binding over a list that is not an input/context reference path is not a lookup target.
    const literal = IRExpression.map({
        source: q.literal(["a1"]),
        binding: "facility",
        body: q.lookup(q.local("facility")),
    });
    expect(
        await Effect.runPromise(
            Effect.result(
                actionExpressions({
                    ir,
                    tx,
                    request: { id: "literal", name: "test", parameters: values },
                }).evaluate(literal)
            )
        )
    ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("MAP binding") } });
});

test("unsupported row-field lookups fail validation before source IO", async () => {
    const ir = definition();
    ir.objectTypes = [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                p("id", Type.string({})),
                p("parent", Type.objectReference({ objectType: "Project" })),
            ],
        },
    ];
    const query = {
        select: [
            q.sub("projects", {
                from: { source: { objectType: "Project" }, binding: "p" },
                select: [q.selectField("parent", q.lookup(q.field("p", "parent")))],
            }),
        ],
    };
    expect(
        await Effect.runPromise(
            Effect.result(
                executeQuery(query, {
                    reader: { ir, loadSubset: (type, scan) => noIO.loadSubset(type, scan) },
                })
            )
        )
    ).toMatchObject({
        _tag: "Failure",
        failure: {
            kind: "InvalidRequest",
            issues: expect.arrayContaining([
                expect.objectContaining({ message: expect.stringContaining("use related") }),
            ]),
        },
    });
});

test("COALESCE preserves loaded entity identity for subsequent relationship traversal", async () => {
    const ir = definition();
    const reference = Type.objectReference({ objectType: "Project" });
    ir.actionTypes[0]!.parameters.push(
        p("preferred", Type.optional({ type: reference })),
        p("fallback", reference)
    );
    ir.objectTypes = [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                p("id", Type.string({})),
                p("title", Type.string({})),
                p("parentId", Type.optional({ type: Type.string({}) })),
            ],
        },
    ];
    ir.linkTypes = [
        {
            id: "parent",
            source: { objectType: "Project", name: "children", displayName: "Children" },
            target: { objectType: "Project", name: "parent", displayName: "Parent" },
            foreignKey: "parentId",
            cardinality: "many",
        },
    ];
    const expression = IRExpression.getAt({
        source: IRExpression.related({
            source: q.coalesce(q.lookup(q.input("preferred")), q.lookup(q.input("fallback"))),
            link: "parent",
        }),
        path: ["title"],
    });
    ir.actionTypes[0]!.parameters.push({
        ...p("result", Type.optional({ type: Type.string({}) })),
        defaultValue: expression,
    });
    expect(validate(ir).kind).toBe("ok");
    const rows = [
        { id: "child", title: "Child", parentId: "parent" },
        { id: "parent", title: "Parent" },
    ];
    const tx: OwnedTransaction = {
        ...noIO,
        get: (_type, key) => Effect.succeed(rows.find((row) => row.id === key)),
        loadSubset: (_type, scan) =>
            Effect.succeed(
                evaluateQuery(
                    rows.map((value) => ({ key: value.id, value })),
                    scan
                )
            ),
    };
    const parameters = { n: 0, flag: false, text: "", fallback: "child" };
    expect(
        await Effect.runPromise(
            actionExpressions({ ir, tx, request: { id: "coalesce", name: "test", parameters } }).evaluate(
                expression
            )
        )
    ).toBe("Parent");
    expect(
        (
            await Effect.runPromise(
                executeQuery(
                    { inputs: ir.actionTypes[0]!.parameters, select: [q.selectField("title", expression)] },
                    {
                        reader: { ir, loadSubset: (type, scan) => tx.loadSubset(type, scan) },
                        inputs: parameters,
                    }
                )
            )
        ).value
    ).toEqual({ title: "Parent" });
});

test("scalar failures roll back earlier action writes; a valid branch commits normally", async () => {
    const ir = definition();
    ir.objectTypes = [
        {
            name: "Result",
            displayName: "Result",
            pluralDisplayName: "Results",
            primaryKey: "id",
            properties: [p("id", Type.string({})), p("value", Type.double({}))],
        },
    ];
    ir.actionTypes[0]!.program = {
        kind: "atomic",
        edits: ["first", "second"].map((id) =>
            ObjectEdit.createObject({
                objectType: "Result",
                values: [
                    { property: ["id"], value: q.literal(id) },
                    {
                        property: ["value"],
                        value:
                            id === "first"
                                ? q.input("n")
                                : q.caseExpression({
                                      branches: [
                                          {
                                              condition: q.input("flag"),
                                              result: q.divide(q.literal(1), q.literal(0)),
                                          },
                                      ],
                                      else: q.add(q.input("n"), q.literal(1)),
                                  }),
                    },
                ],
            })
        ),
    };
    expect(validate(ir).kind).toBe("ok");
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "scalar-rollback",
                    mutators: {
                        test: (tx, request) => executeAction({ ir, tx, request }).pipe(Effect.asVoid),
                    },
                });
                expect(
                    yield* Effect.result(
                        backend.applyAction({
                            id: "invalid",
                            name: "test",
                            parameters: { n: 3, text: "", flag: true },
                        })
                    )
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidRequest" },
                });
                expect((yield* readObjects(backend, objectSubset("Result"))).rows).toEqual([]);
                expect((yield* backend.changes!.pull({})).commits).toEqual([]);
                expect(
                    (yield* backend.applyAction({
                        id: "valid",
                        name: "test",
                        parameters: { n: 3, text: "", flag: false },
                    })).outcome
                ).toBe("committed");
                expect(
                    (yield* readObjects(backend, objectSubset("Result"))).rows.map((r) => r.value)
                ).toEqual([
                    { id: "first", value: 3 },
                    { id: "second", value: 4 },
                ]);
            })
        )
    );
});

const projects = (): OntologyIR => {
    const ir = definition();
    ir.objectTypes = [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                p("id", Type.string({})),
                p("title", Type.string({})),
                p("status", Type.string({})),
                p("parentId", Type.optional({ type: Type.string({}) })),
            ],
        },
    ];
    ir.linkTypes = [
        {
            id: "parent",
            source: { objectType: "Project", name: "children", displayName: "Children" },
            target: { objectType: "Project", name: "parent", displayName: "Parent" },
            foreignKey: "parentId",
            cardinality: "many",
        },
    ];
    return ir;
};

test("a resolution reads each looked-up object and related subset once, however many defaults read it", async () => {
    const ir = projects();
    const project = q.lookup(q.input("project"));
    const own = (path: string) => IRExpression.getAt({ source: project, path: [path] });
    const inherited = (path: string) =>
        IRExpression.getAt({
            source: IRExpression.related({ source: project, link: "parent" }),
            path: [path],
        });
    ir.actionTypes[0]!.parameters = [
        p("project", Type.objectReference({ objectType: "Project" })),
        ...["title", "status", "parentId"].map((name) => ({
            ...p(name, Type.optional({ type: Type.string({}) })),
            defaultValue: own(name),
        })),
        ...["title", "status"].map((name) => ({
            ...p(`parent${name}`, Type.optional({ type: Type.string({}) })),
            defaultValue: inherited(name),
        })),
    ];
    expect(validate(ir).kind).toBe("ok");
    const rows = [
        { id: "child", title: "Child", status: "open", parentId: "parent" },
        { id: "parent", title: "Parent", status: "closed" },
    ];
    const reads: string[] = [];
    const read: OwnedTransaction = {
        ...noIO,
        get: (type, key) =>
            Effect.sync(() => {
                reads.push(`get ${type} ${String(key)}`);
                return rows.find((row) => row.id === key);
            }),
        loadSubset: (type, scan) =>
            Effect.sync(() => {
                reads.push(`subset ${type}`);
                return evaluateQuery(
                    rows.map((value) => ({ key: value.id, value })),
                    scan
                );
            }),
    };
    const resolve = (parameters: Record<string, unknown>) =>
        Effect.runPromise(resolveReadActionParameters({ ir, read, name: "test", parameters }));
    expect(await resolve({ project: "child" })).toEqual({
        project: "child",
        title: "Child",
        status: "open",
        parentId: "parent",
        parenttitle: "Parent",
        parentstatus: "closed",
    });
    // Five defaults read the project and two of them its parent: one read each.
    expect(reads).toEqual(["get Project child", "subset Project"]);
    // Nothing is remembered between resolutions, and each object has its own read.
    reads.length = 0;
    expect(await resolve({ project: "parent" })).toMatchObject({ title: "Parent", status: "closed" });
    expect(reads).toEqual(["get Project parent"]);
    // A read that fails is not remembered as a missing object.
    let failures = 0;
    const flaky: OwnedTransaction = {
        ...read,
        get: (type, key) =>
            failures++ === 0
                ? Effect.fail(
                      new BackendError({
                          operation: "get",
                          kind: "Unavailable",
                          retryable: true,
                          message: "Source unavailable.",
                      })
                  )
                : read.get(type, key),
    };
    const unavailable = await Effect.runPromise(
        Effect.result(
            resolveReadActionParameters({ ir, read: flaky, name: "test", parameters: { project: "child" } })
        )
    );
    expect(unavailable).toMatchObject({ _tag: "Failure", failure: { kind: "Unavailable" } });
});

test("an executing action reads its own earlier writes through the transaction", async () => {
    // Shared reads belong to resolution, which only reads. Execution must not reuse a lookup made
    // before one of its own steps changed the object.
    const ir = projects();
    ir.actionTypes[0]!.parameters = [
        p("project", Type.objectReference({ objectType: "Project" })),
        p("other", Type.objectReference({ objectType: "Project" })),
        {
            ...p("before", Type.optional({ type: Type.string({}) })),
            defaultValue: IRExpression.getAt({ source: q.lookup(q.input("project")), path: ["title"] }),
        },
    ];
    ir.actionTypes[0]!.program = {
        kind: "atomic",
        edits: [
            ObjectEdit.updateObject({
                object: { name: "project" },
                values: [{ property: ["title"], value: q.literal("Renamed") }],
            }),
            ObjectEdit.updateObject({
                object: { name: "other" },
                values: [
                    {
                        property: ["title"],
                        value: IRExpression.getAt({ source: q.lookup(q.input("project")), path: ["title"] }),
                    },
                    { property: ["status"], value: q.input("before") },
                ],
            }),
        ],
    };
    expect(validate(ir).kind).toBe("ok");
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "own-writes",
                    mutators: {
                        test: (tx, request) => executeAction({ ir, tx, request }).pipe(Effect.asVoid),
                    },
                });
                yield* backend.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Project", { id: "one", title: "Original", status: "open" });
                        yield* tx.put("Project", { id: "two", title: "Two", status: "open" });
                    })
                );
                yield* backend.applyAction({
                    id: "rename",
                    name: "test",
                    parameters: { project: "one", other: "two" },
                });
                const rows = (yield* readObjects(backend, objectSubset("Project"))).rows.map(
                    (row) => row.value
                );
                expect(rows).toEqual([
                    { id: "one", title: "Renamed", status: "open" },
                    // The default resolved before the write; the step's own lookup saw it.
                    { id: "two", title: "Renamed", status: "Original" },
                ]);
            })
        )
    );
});
