import {
    implementOntology as makeImplementation,
    inputPath,
    Type,
    Expression,
    recordExpression,
} from "@party-stack/ontology-spec";
import { eq, field, selectField, sub, local } from "@party-stack/ontology-spec/query/ir";
import { expect, test } from "vitest";
import { contentAndPins, notes, v1, v2 } from "../testing/notes.js";
import { compileUpgradePlan } from "./plan.js";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

const old = { id: "n", body: "before" };
const edge = contentAndPins.migrations[0];
test("an anonymous ontology can acquire an ID but upgrades cannot drop or replace it", () => {
    const id = "example.notes";
    const target = { ...contentAndPins, ontology: { ...contentAndPins.ontology, id } };
    expect(compileUpgradePlan(target, v1).module.ontology.id).toBe(id);
    const from = { ...v1, ontology: { ...v1.ontology, id } };
    const migrations = [{ ...edge, from }];
    expect(compileUpgradePlan({ ...target, migrations }, from).module.ontology.id).toBe(id);
    for (const other of [undefined, "other.notes"]) {
        const ontology = { ...target.ontology, id: other };
        expect(() => compileUpgradePlan({ ...target, migrations, ontology }, from)).toThrow("ontology ID");
    }
});

test("stable identities map the read, write and existing rows without turning edits into unpins", () => {
    const plan = compileUpgradePlan(contentAndPins, v1);
    expect(plan.steps[0]?.actions.get("create")?.kind).toBe("inferred");
    expect(plan.steps[0]?.actions.get("edit")?.kind).toBe("inferred");
    expect(plan.migrateObject("Note", old)).toEqual({
        objectType: "Note",
        value: { id: "n", content: "before", pinned: false },
    });
    const edit = plan.migrateAction("edit", { note: "n", body: "new" });
    expect(edit).toEqual({ actionType: "edit", parameters: { note: "n", content: "new" }, explicit: false });
    expect(plan.previousView("Note")!.read({ id: "n", content: "new", pinned: true })).toEqual({
        id: "n",
        body: "new",
    });
    expect(plan.translateProperty("Note", ["body"])).toEqual({ objectType: "Note", path: ["content"] });
    expect(() => plan.migrateAction("edit", { note: "n", body: "new", pinned: false })).toThrow(
        /unexpected|excess/i
    );
    expect(() => plan.migrateAction("pin", { note: "n" })).toThrow("Unknown source action");
});

test("installing across a skipped release composes adjacent proofs in both directions", () => {
    const target = notes("3", "text");
    const module = makeImplementation(target.ontology, {
        ...target,
        migrations: [edge, { id: "rename", from: v2 }],
    });
    const plan = compileUpgradePlan(module, v1);
    expect(plan.steps.map((s) => s.id)).toEqual(["content-and-pins", "rename"]);
    expect(plan.migrateObject("Note", old)?.value).toEqual({ id: "n", text: "before", pinned: false });
    expect(plan.previousView("Note")!.read({ id: "n", text: "changed", pinned: true })).toEqual({
        id: "n",
        body: "changed",
    });
    expect(plan.migrateAction("edit", { note: "n", body: "change" }).parameters).toEqual({
        note: "n",
        text: "change",
    });
    expect(compileUpgradePlan(module, v2).steps).toHaveLength(1);
    expect(compileUpgradePlan(module, target).steps).toHaveLength(0);
    expect(() => compileUpgradePlan(module, notes("4", "body"))).toThrow("No upgrade path");
    expect(() => compileUpgradePlan(module, notes("1", "unrelated"))).toThrow("drift");
    expect(() => compileUpgradePlan({ ...module, migrations: [edge, edge] }, v1)).toThrow(
        "Duplicate revision"
    );
    expect(() =>
        compileUpgradePlan({ ...module, migrations: [edge, { id: edge.id, from: v2 }] }, v1)
    ).toThrow("unique");
    target.ontology.objectTypes.length = 0;
    expect(plan.module.ontology.objectTypes).toHaveLength(1);
});

test("a changed action never blocks a compatible physical migration or silently drops inputs", () => {
    const target = notes("3", "content");
    target.ontology.actionTypes[1]!.parameters[1]!.id = "replacement";
    const plan = compileUpgradePlan({ ...target, migrations: [{ id: "new-effect", from: v2 }] }, v2);
    expect(plan.steps[0]!.rewrites).toEqual([]);
    expect(() => plan.migrateAction("edit", { note: "n", content: "value" })).toThrow("different identity");
    target.ontology.actionTypes[1]!.parameters[1]!.id = undefined;
    expect(() =>
        compileUpgradePlan({ ...target, migrations: [{ id: "missing", from: v2 }] }, v2).migrateAction(
            "edit",
            {
                note: "n",
                content: "x",
            }
        )
    ).toThrow("different identity");
    delete target.ontology.actionTypes[1]!.program;
    target.ontology.actionTypes[1]!.parameters.pop();
    expect(() =>
        compileUpgradePlan(
            { ...target, migrations: [{ id: "missing", from: v2, actions: { edit: recordExpression({}) } }] },
            v2
        )
    ).toThrow("Missing value");
});

test("without evidence a rename needs an explicit row and argument mapping", () => {
    const before = notes("1", "body"),
        after = notes("2", "content");
    for (const revision of [before, after]) {
        delete revision.ontology.objectTypes[0]!.properties[1]!.id;
        delete revision.ontology.actionTypes[1]!.parameters[1]!.id;
    }
    const transition = { id: edge.id, from: before };
    expect(() => compileUpgradePlan({ ...after, migrations: [transition] }, before)).toThrow("Missing value");
    const objects = edge.objects;
    const actions = { edit: recordExpression({ note: inputPath("note"), content: inputPath("body") }) };
    const plan = compileUpgradePlan({ ...after, migrations: [{ ...transition, objects, actions }] }, before);
    expect(plan.migrateAction("edit", { note: "n", body: "new" }).parameters).toEqual({
        note: "n",
        content: "new",
    });
    expect(plan.previousView("Note")?.read({ id: "n", content: "before", pinned: true })).toEqual(old);
});

test("a conversion must be checked and cannot be used to prove order or inferred reverse reads", () => {
    const next = notes("3", "priority", Type.integer({}));
    const transition = { id: "numeric", from: v2 };
    const priority = Expression.cast({ target: "integer", expression: inputPath("content") });
    expect(() => compileUpgradePlan({ ...next, migrations: [transition] }, v2)).toThrow(
        "explicit conversion"
    );
    const plan = compileUpgradePlan(
        {
            ...next,
            migrations: [
                {
                    ...transition,
                    objects: {
                        Note: recordExpression({
                            id: inputPath("id"),
                            priority,
                            pinned: inputPath("pinned"),
                        }),
                    },
                    actions: { edit: recordExpression({ note: inputPath("note"), priority }) },
                },
            ],
        },
        v2
    );
    expect(plan.migrateAction("edit", { note: "a", content: "2" }).parameters).toEqual({
        note: "a",
        priority: 2,
    });
    expect(() => plan.migrateAction("create", { id: "a", content: "2" })).toThrow("explicit conversion");
    expect(plan.translateProperty("Note", ["content"])).toBeUndefined();
    expect(plan.previousView("Note")).toBeUndefined();
    expect(() => plan.migrateObject("Note", { id: "n", content: "two", pinned: true })).toThrow(
        "integer text"
    );
    expect(
        ["10", "2"].map(
            (content) => plan.migrateObject("Note", { id: "n", content, pinned: true })?.value.priority
        )
    ).toEqual([10, 2]);
});

test("additional writes, opaque implementations, drops and wrong object identities are never inferred", () => {
    const after = notes("2", "content");
    after.ontology.actionTypes[1]!.program!.edits.push(...after.ontology.actionTypes[2]!.program!.edits);
    const edit = () =>
        compileUpgradePlan({ ...after, migrations: [edge] }, v1).migrateAction("edit", {
            note: "n",
            body: "x",
        });
    expect(edit).toThrow("explicit compatibility");
    delete after.ontology.actionTypes[1]!.program;
    expect(edit).toThrow("explicit compatibility");
    after.ontology.objectTypes[0]!.id = "replacement";
    expect(edit).toThrow("discarded");
});

test("index and implementation choices remain independent from the schema revision", () => {
    const module: ReleaseManifest = {
        ...v2,
        indexes: [
            {
                kind: "ordered",
                name: "list",
                objectType: "Note",
                expressions: [inputPath("pinned"), inputPath("id")],
            },
        ],
        implementation: { id: "build-2" },
    };
    expect(compileUpgradePlan(module, v2).steps).toEqual([]);
    expect(() =>
        compileUpgradePlan(
            {
                ...module,
                indexes: [
                    { kind: "membership", name: "bad", objectType: "Note", expression: inputPath("id") },
                ],
            },
            v2
        )
    ).toThrow(/scalar-array/);
    expect(() =>
        compileUpgradePlan(
            {
                ...module,
                implementation: {
                    id: "build-3",
                    functions: { missing: { external: "unavailable", version: "1" } },
                },
            },
            v2
        )
    ).toThrow("Unknown function");
});

test("module requirements reject ambiguous code and unsupported physical index kinds", () => {
    const revision = {
        ...v2,
        ontology: {
            ...v2.ontology,
            functions: [{ name: "title", displayName: "Title", parameters: [], returnType: Type.string({}) }],
        },
    };
    const release = (binding: import("@party-stack/ontology-spec").FunctionBinding) => ({
        ...revision,
        implementation: { id: "app", functions: { title: binding } },
    });
    const external = { external: "host.title", version: "1" };
    const artifact = { artifact: "build-1", export: "title", version: "v1" };
    expect(compileUpgradePlan(release(external), revision).steps).toEqual([]);
    expect(compileUpgradePlan(release(artifact), revision).steps).toEqual([]);
    expect(() => compileUpgradePlan({ ...revision, implementation: { id: "app" } }, revision)).toThrow(
        /function binding/
    );
    // @ts-expect-error A host reading serialized input still has to reject both targets at runtime.
    expect(() => compileUpgradePlan(release({ ...external, ...artifact }), revision)).toThrow(
        /function binding/
    );
    expect(() =>
        compileUpgradePlan(
            {
                ...revision,
                indexes: [
                    {
                        name: "search",
                        objectType: "Note",
                        property: "content",
                        // @ts-expect-error An unknown index kind cannot be lowered as a scalar index.
                        kind: "phonetic",
                    },
                ],
            },
            revision
        )
    ).toThrow(/index kind/);
});

test("invalid defaults, unknown inputs and a rekey fail at planning time even on an empty store", () => {
    for (const [bad, reason] of [
        [Expression.literal({ value: "false" }), /boolean/i],
        [inputPath("missing"), /Unknown query input/],
        [inputPath("body"), /Incompatible conversion/],
        [Expression.now({}), /Clock and random/],
    ] as const) {
        expect(() =>
            compileUpgradePlan(
                {
                    ...v2,
                    migrations: [
                        {
                            ...edge,
                            objects: {
                                Note: recordExpression({
                                    id: inputPath("id"),
                                    content: inputPath("body"),
                                    pinned: bad,
                                }),
                            },
                        },
                    ],
                },
                v1
            )
        ).toThrow(reason);
    }
    const target = notes("2", "content");
    target.ontology.objectTypes[0]!.primaryKey = "content";
    expect(() => compileUpgradePlan({ ...target, migrations: [edge] }, v1)).toThrow("primary key");
});

test("rewrites nested entity demand lexically while preserving output aliases and page boundaries", () => {
    const plan = compileUpgradePlan(contentAndPins, v1);
    const page = { limit: 3, after: { values: ["9"], key: "z" } };
    const select = [
        sub("old", {
            from: { source: { objectType: "Note" }, binding: "n" },
            orderBy: [{ expression: field("n", "body") }],
            page,
            select: [
                selectField("body", field("n", "body")),
                sub("matches", {
                    from: { source: { objectType: "Note" }, binding: "s" },
                    where: eq(field("n", "body"), field("s", "body")),
                    select: [selectField("value", local("s"))],
                }),
            ],
        }),
    ];
    const next = plan.translateQuery({ select });
    expect(next.select).toMatchObject([
        {
            value: {
                name: "old",
                query: {
                    orderBy: [{ expression: field("n", "content") }],
                    page,
                    select: [
                        { value: { name: "body", expression: field("n", "content") } },
                        { value: { query: { where: eq(field("n", "content"), field("s", "content")) } } },
                    ],
                },
            },
        },
    ]);
    expect(select).toMatchObject([{ value: { query: { orderBy: [{ expression: field("n", "body") }] } } }]);
});
