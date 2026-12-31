import { describe, expect, expectTypeOf, it } from "vitest";
import { createOntology, lookup, caseWhen as chooseEdits, deleteObject, updateObject } from "./program.js";
import {
    ensureContent,
    caseWhen,
    compileQuery,
    now,
    queryBuilder,
    eq,
    type QueryInputs,
    type QueryResult,
    slice,
} from "./query/index.js";
import { validateQueryDocument } from "./query/ir.js";
import { schema as s, Type as IRType, StringConstraint, validate } from "./index.js";
import type { attachment, OntologyReference, timestamp } from "./utils/values.js";

describe("schema authoring", () => {
    it("preserves types on the present branch of an optional schema fragment", () => {
        const define = (enabled: boolean) =>
            s.ontology({
                objectTypes: {
                    Task: s.objectType({
                        primaryKey: "id",
                        properties: {
                            id: s.string(),
                            ...(enabled && { note: s.optional(s.string()), rank: s.integer() }),
                        },
                    }),
                },
                actionTypes: {
                    ...(enabled && {
                        rank: s.actionType({ parameters: { rank: s.integer() }, returnType: s.boolean() }),
                    }),
                },
            });
        const app = define(false);
        expect(app.actionTypes).toEqual([]);
        expectTypeOf<typeof app.Type.objectTypes.Task.properties>().toEqualTypeOf<{
            id: string;
            note?: string;
            rank?: number;
        }>();
        expectTypeOf<typeof app.Type.actionTypes>().toEqualTypeOf<{
            rank?: { parameters: { rank: number }; returnType: boolean };
        }>();
    });
    const address = s.struct({ city: s.string(), line2: s.optional(s.string()) });
    const photo = s.image(["image/png", "image/jpeg"]);
    const ontology = s.ontology({
        types: { Address: address },
        objectTypes: ({ reference }) => ({
            User: s.objectType({
                properties: {
                    id: { type: s.string(), id: "key" },
                    status: s.oneOf(["active", "disabled"]),
                    avatar: s.optional(photo),
                    address: reference("Address"),
                },
                primaryKey: "id",
            }),
            Task: s.objectType({
                properties: {
                    id: s.integer(),
                    ownerId: s.objectReference("User"),
                    location: reference("Address"),
                },
                primaryKey: "id",
            }),
        }),
        linkTypes: [
            {
                source: { name: "tasks", objectType: "Task", displayName: "Tasks" },
                target: { name: "owner", objectType: "User", displayName: "Owner" },
                foreignKey: "ownerId",
                cardinality: "many",
            },
        ],
        actionTypes: {
            createTask: s.actionType({
                parameters: {
                    owner: s.objectReference("User"),
                    title: s.string(),
                    notes: s.optional(s.string()),
                    createdAt: { type: s.timestamp(), defaultValue: now() },
                },
                returnType: s.integer(),
            }),
        },
        functions: {
            searchTasks: s.functionSignature({
                parameters: { query: s.string(), limit: s.optional(s.integer()) },
                returnType: s.list(s.objectReference("Task", "integer")),
            }),
            images: s.functionSignature({ parameters: { files: s.list(photo) }, returnType: photo }),
        },
    });
    type App = typeof ontology.Type;
    it("writes ordinary IR with explicit reusable definitions", () => {
        expect(ontology.types.map((t) => t.name)).toEqual(["Address"]);
        expect(ontology.objectTypes[0]?.properties[0]?.id).toBe("key");
        expect(validate(JSON.parse(JSON.stringify(ontology))).kind).toBe("ok");
        expectTypeOf<App["objectTypes"]["User"]["properties"]>().toEqualTypeOf<{
            id: string;
            status: "active" | "disabled";
            avatar?: attachment<"image/png" | "image/jpeg">;
            address: { city: string; line2?: string };
        }>();
        expectTypeOf<App["actionTypes"]["createTask"]["parameters"]>().toEqualTypeOf<{
            owner: string;
            title: string;
            notes?: string | null;
            createdAt?: timestamp;
        }>();
        expectTypeOf<App["actionTypes"]["createTask"]["returnType"]>().toEqualTypeOf<number>();
        expectTypeOf<App["functions"]["searchTasks"]["parameters"]>().toEqualTypeOf<{
            query: string;
            limit?: number;
        }>();
        expectTypeOf<App["functions"]["searchTasks"]["returnType"]>().toEqualTypeOf<number[]>();
        expectTypeOf<App["functions"]["images"]["inputParameters"]["files"]>().toEqualTypeOf<
            (attachment<"image/png" | "image/jpeg"> | Blob)[]
        >();
        expectTypeOf<App["linkTypes"]["User"]["tasks"]>().toEqualTypeOf<{
            objectType: "Task";
            cardinality: "many";
        }>();
    });
    it("requires explicit references to the declared type and keeps unused declarations", () => {
        const base = { Status: s.oneOf(["open", "done"]) };
        const wrapper = s.struct({ status: s.reference(base, "Status") });
        const types = { ...base, Wrapper: wrapper };
        const ir = s.ontology({ types });
        expect(ir.types.map((t) => t.name)).toEqual(["Status", "Wrapper"]);
        expect(ir.types[1]?.type).toMatchObject({
            kind: "struct",
            value: { fields: [{ name: "status", type: { kind: "reference", value: { name: "Status" } } }] },
        });
        expect(() => s.ontology({ types: { Wrapper: wrapper } })).toThrow("Status");
        expect(() => s.ontology({ types: { Status: s.integer(), Wrapper: wrapper } })).toThrow("Status");
        expect(() =>
            s.ontology({
                types,
                objectTypes: ({ reference }) => ({
                    // @ts-expect-error misspelled named reference
                    Invalid: s.objectType({ primaryKey: "id", properties: { id: reference("State") } }),
                }),
            })
        ).toThrow("State");
        // @ts-expect-error defaults belong to action parameters
        expect(() => s.struct({ time: { type: s.timestamp(), defaultValue: now() } })).toThrow("Only action");
    });
    it("projects a serializable byte slice of an attachment", () => {
        const files = s.ontology({
            objectTypes: {
                File: s.objectType({
                    properties: { id: s.string(), data: s.attachment() },
                    primaryKey: "id",
                }),
            },
        });
        const q = queryBuilder<typeof files.Type>()
            .from({ f: "File" })
            .select(({ f }) => ({ header: slice(f.data, { offset: 0, length: 256 }) }));
        expectTypeOf<QueryResult<typeof q>[number]["header"]>().toExtend<
            import("./slice.js").AttachmentSlice
        >();
        expect(JSON.stringify(compileQuery(q).document)).toContain("256");
        const eager = queryBuilder<typeof files.Type>()
            .from({ f: "File" })
            .select(({ f }) => ({
                original: ensureContent(f.data),
                header: ensureContent(slice(f.data, { offset: 4, length: 12 })),
            }));
        expectTypeOf<QueryResult<typeof eager>[number]["header"]>().toExtend<
            import("./slice.js").AttachmentSlice
        >();
        expectTypeOf<QueryResult<typeof eager>[number]["original"]>().toEqualTypeOf<attachment>();
        const doc = compileQuery(eager).document;
        expect(doc.select[0]).toMatchObject({
            value: {
                query: {
                    select: [
                        { value: { name: "original", ensureContent: true } },
                        { value: { name: "header", ensureContent: true } },
                    ],
                },
            },
        });
        expect(validateQueryDocument(files, doc, { mode: "pin" })).toEqual([]);
        expect(validateQueryDocument(files, doc, { mode: "entity" })).not.toEqual([]);
        const invalid = queryBuilder<typeof files.Type>()
            .from({ f: "File" })
            .select(({ f }) => ({
                // @ts-expect-error a scalar ID is not a file
                file: ensureContent(f.id),
            }));
        expect(validateQueryDocument(files, compileQuery(invalid).document)[0]?.message).toContain("Content");
        expect(() =>
            compileQuery(
                queryBuilder<typeof files.Type>()
                    .from({ f: "File" })
                    // @ts-expect-error ensureContent must be a field selection, never inside a struct
                    .select(({ f }) => ({ card: { file: ensureContent(f.data) } }))
            )
        ).toThrow("terminal");
        expect(() => slice({ id: "bad" }, { offset: -1 })).toThrow(RangeError);
    });
    it("shares its inputs with typed queries", () => {
        const query = queryBuilder<App>();
        const q = query({ inputs: { status: s.oneOf(["active", "disabled"]) } })
            .from({ u: "User" })
            .where(({ u, $inputs }) => eq(u.status, $inputs.status))
            .select(({ u }) => ({ id: u.id }));
        expectTypeOf<QueryInputs<typeof q>["status"]>().toEqualTypeOf<"active" | "disabled">();
        expect(compileQuery(q).document.inputs?.[0]?.type.kind).toBe("string");
        // @ts-expect-error misspelled field
        query.from({ u: "User" }).select(({ u }) => ({ id: u.other }));
        // @ts-expect-error undeclared primary key
        s.objectType({ properties: { id: s.integer() }, primaryKey: "key" });
        // @ts-expect-error optional keys are not allowed
        s.objectType({ properties: { id: s.optional(s.integer()) }, primaryKey: "id" });
    });
    it("checks the declared key of a reference even through nested types", () => {
        expect(() =>
            s.ontology({
                objectTypes: {
                    Ticket: s.objectType({
                        properties: { id: s.integer(), previous: s.optional(s.objectReference("Ticket")) },
                        primaryKey: "id",
                    }),
                },
            })
        ).toThrow("Expected string key");
    });
    it("accepts compact and record forms of generated union constructors", () => {
        expect(IRType.list(IRType.string())).toEqual(IRType.list({ elementType: IRType.string({}) }));
        expect(IRType.string()).toEqual(IRType.string({}));
        const status = s.string({ constraint: StringConstraint.enum([{ value: "done", label: "Done" }]) });
        expectTypeOf<typeof status.Type>().toEqualTypeOf<"done">();
        expect(IRType.reference("User")).toEqual(IRType.reference({ name: "User" }));
        expect(IRType.struct([])).toEqual(IRType.struct({ fields: [] }));
        const type = IRType.optional(IRType.integer());
        expect(type.value.type.kind).toBe("integer");
        expectTypeOf(type.value.type.kind).toEqualTypeOf<"integer">();
    });
});

it("accepts the whole action parameter record when it already matches the created object", () => {
    const parameters = { id: s.string(), text: s.string() };
    const ir = s.ontology({
        objectTypes: { Line: s.objectType({ primaryKey: "id", properties: parameters }) },
        actionTypes: ({ createObject }) => ({
            whole: s.actionType({ parameters, program: (values) => [createObject("Line", values)] }),
            fields: s.actionType({
                parameters,
                program: ({ id, text }) => [createObject("Line", { id, text })],
            }),
        }),
    });
    expect(validate(ir).kind).toBe("ok");
    expect(ir.actionTypes[0]!.program?.edits).toEqual(ir.actionTypes[1]!.program?.edits);
    expect(ir.actionTypes[0]!.program?.edits).toHaveLength(1);
});

it("compiles typed action programs with numeric named keys and literal lists", async () => {
    const { cast } = await import("./expression.js");
    const types = { TaskId: s.integer() };
    const objects = {
        Task: s.objectType({
            primaryKey: "id",
            properties: { id: s.reference(types, "TaskId"), tags: s.list(s.string()), priority: s.integer() },
        }),
    };
    const tasks = s.ontology({
        types,
        objectTypes: objects,
        actionTypes: ({ objectReference, createObject }) => ({
            add: s.actionType({
                parameters: { id: s.reference(types, "TaskId") },
                program: ({ id }) => [createObject("Task", { id, tags: [], priority: 0 })],
            }),
            change: s.actionType({
                parameters: { task: objectReference("Task"), text: s.string() },
                program: ({ task, text }) => [
                    updateObject(task, { tags: ["work", "urgent"], priority: cast(text, "integer") }),
                ],
            }),
            remove: s.actionType({
                parameters: { task: objectReference("Task") },
                program: ({ task }) => [deleteObject(task)],
            }),
        }),
    });
    expectTypeOf<(typeof tasks.Type)["actionTypes"]["change"]["parameters"]>().toEqualTypeOf<{
        task: number;
        text: string;
    }>();
    expect(tasks.actionTypes[0]?.program!.edits[0]).toMatchObject({
        kind: "createObject",
        value: {
            values: [
                { property: ["id"] },
                { property: ["tags"], value: { kind: "literal", value: { value: [] } } },
                { property: ["priority"] },
            ],
        },
    });
    expect(tasks.actionTypes[1]?.program!.edits[0]).toMatchObject({
        kind: "updateObject",
        value: {
            values: [
                { property: ["tags"], value: { kind: "literal", value: { value: ["work", "urgent"] } } },
                { property: ["priority"], value: { kind: "cast" } },
            ],
        },
    });
    expect(tasks.actionTypes[2]?.program!.edits[0]).toEqual({
        kind: "deleteObject",
        value: { object: { name: "task" } },
    });
    function invalidPrograms() {
        s.ontology({
            types,
            objectTypes: objects,
            actionTypes: ({ objectReference, createObject }) => ({
                edit: s.actionType({
                    parameters: { task: objectReference("Task"), text: s.string() },
                    program: ({ task, text }) => [
                        // @ts-expect-error the property does not exist
                        updateObject(task, { typo: 1 }),
                        // @ts-expect-error primary keys are immutable
                        updateObject(task, { id: 1 }),
                        // @ts-expect-error text must first be converted
                        updateObject(task, { priority: text }),
                        // @ts-expect-error the priority property is required
                        createObject("Task", { id: 1, tags: [] }),
                    ],
                }),
            }),
        });
        // @ts-expect-error the default must match its parameter
        s.actionType({ parameters: { at: { type: s.integer(), defaultValue: now() } } });
    }
    void invalidPrograms;
});

it("carries a logical ontology ID independently of local names", () => {
    const app = s.ontology({ id: "example.board", types: { Status: s.oneOf(["open", "done"]) } });
    expect(app.id).toBe("example.board");
    expect(app.types[0]?.name).toBe("Status");
    expectTypeOf<typeof app.Types.Status>().toEqualTypeOf<"open" | "done">();
    expect(app).not.toHaveProperty("Types");
    for (const id of ["", " ", " example.board"]) expect(() => s.ontology({ id })).toThrow("Ontology ID");
});

it("checks before branding and rejects accidental mixing of named IDs", async () => {
    const { checkType } = await import("./codecs/index.js");
    const id = s.string({ constraint: StringConstraint.regex("^id-[0-9]+$") });
    const app = s.ontology({
        id: "example.accounts",
        types: {
            User: s.namedType(id, { nominal: true }),
            Team: s.namedType(id, { nominal: true }),
            Alias: id,
        },
    });
    const other = s.ontology({ id: "another.accounts", types: { User: s.namedType(id, { nominal: true }) } });
    const user = checkType(app, "User", "id-123");
    expectTypeOf(user).not.toExtend<typeof other.Types.User>();
    expectTypeOf(user).toEqualTypeOf<typeof app.Types.User>();
    expect(() => s.ontology({ types: { User: s.namedType(id, { nominal: true }) } })).toThrow("ontology ID");
    expect(user).toBe("id-123");
    expect(() => checkType(app, "Team", "invalid")).toThrow();
    expectTypeOf(user).not.toExtend<typeof app.Types.Team>();
    expectTypeOf<string>().not.toExtend<typeof user>();
    expectTypeOf<typeof app.Types.Alias>().toEqualTypeOf<string>();
});

it("checkType returns the SDK representation even inside nominal structured types", async () => {
    const { checkType } = await import("./codecs/index.js");
    const app = s.ontology({
        id: "example.batch",
        types: {
            Batch: s.namedType(s.struct({ results: s.list(s.result(s.integer(), s.string())) }), {
                nominal: true,
            }),
        },
    });
    const value = {
        results: [
            { kind: "ok", value: 5 },
            { kind: "err", value: "busy" },
        ],
    };
    const batch = checkType(app, "Batch", value);
    expectTypeOf(batch).toEqualTypeOf<typeof app.Types.Batch>();
    expect(batch).toEqual(value);
    expect(() => checkType(app, "Batch", { results: [{ kind: "ok", value: "x" }] })).toThrow();
});

it("requires the matching named key for a branded foreign key in a separate fragment", () => {
    const types = {
        UserId: s.namedType(s.string(), { nominal: true }),
        TeamId: s.namedType(s.string(), { nominal: true }),
    };
    const id = "example.accounts";
    const User = s.objectType({ primaryKey: "id", properties: { id: s.reference(types, "UserId", id) } });
    const app = s.ontology({ id, types, objectTypes: { User } });
    expectTypeOf<typeof app.Type.objectTypes.User.properties.id>().toEqualTypeOf<typeof app.Types.UserId>();
    expect(() => s.ontology({ id: "different", types, objectTypes: { User } })).toThrow("another ontology");
    for (const owner of [
        s.objectReference("User"),
        s.objectReference("User", s.reference(types, "TeamId", id)),
    ]) {
        const Task = s.objectType({ primaryKey: "id", properties: { id: s.integer(), owner } });
        expect(() => s.ontology({ id, types, objectTypes: { User, Task } })).toThrow("User");
    }
});

it("accepts any concrete handle in dynamic fields without narrowing dynamic inputs to a schema", () => {
    const editor = s.ontology({ id: "editor" });
    const typed = s.ontologyReference(editor);
    const dynamic = s.ontologyReference();
    expect(dynamic.ir).toStrictEqual({ kind: "ontologyReference", value: {} });
    expectTypeOf<typeof dynamic.Type>().toEqualTypeOf<OntologyReference>();
    expectTypeOf<typeof typed.Type>().toEqualTypeOf<OntologyReference<"editor", typeof editor.Type>>();
    expectTypeOf<typeof typed.Type>().toExtend<typeof dynamic.Type>();
    expectTypeOf<typeof dynamic.Type>().not.toExtend<typeof typed.Type>();
    // @ts-expect-error A typed property requires its schema.
    expect(() => s.ontologyReference("editor")).toThrow(/schema/);

    const objectTypes = {
        Page: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), editor: typed, data: dynamic },
        }),
    };
    const app = s.ontology({
        objectTypes,
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { editor: typed },
                program: ({ editor }) => [
                    createObject("Page", { id: "p", editor, data: editor }),
                    createObject("Page", {
                        id: "q",
                        editor,
                        data: createOntology(s.ontology({ id: "directory" })),
                    }),
                ],
            }),
        }),
    });
    expect(validate(app).kind).toBe("ok");
    expect(() =>
        s.ontology({
            objectTypes,
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: { data: dynamic },
                    // @ts-expect-error A dynamic reference has no guarantee about the target.
                    program: ({ data }) => [createObject("Page", { id: "p", editor: data, data })],
                }),
            }),
        })
    ).toThrow(/dynamic ontology reference.*editor ontology reference/);
});

it("requires a stable target and restricts allocation to assignments of the right ontology", () => {
    const target = s.ontology({ id: "editor" });
    expect(() => s.ontologyReference(s.ontology({}))).toThrow(/stable/);
    expect(() => createOntology(s.ontology({}))).toThrow(/stable/);
    for (const ontology of ["", " ", " editor"]) {
        const types = [{ name: "Data", type: IRType.ontologyReference({ ontology }) }];
        expect(validate({ ...target, types }).kind).toBe("err");
    }
    const type = s.ontologyReference(target);
    expect(type.ir).toEqual({ kind: "ontologyReference", value: { ontology: "editor" } });
    const objectTypes = {
        Page: s.objectType({ primaryKey: "id", properties: { id: s.string(), editor: type } }),
    };
    expect(() =>
        s.ontology({
            objectTypes,
            actionTypes: ({ createObject }) => ({
                add: s.actionType({
                    parameters: {},
                    program: () => [
                        createObject("Page", {
                            id: "p",
                            // @ts-expect-error allocating a different ontology does not satisfy this property
                            editor: createOntology(s.ontology({ id: "other" })),
                        }),
                    ],
                }),
            }),
        })
    ).toThrow(/editor ontology reference/);
    expect(() =>
        s.ontology({
            actionTypes: {
                submit: s.actionType({
                    parameters: { ref: { type, defaultValue: createOntology(target) } },
                }),
            },
        })
    ).toThrow(/Only action assignments/);
    const app = s.ontology({ objectTypes });
    const query = queryBuilder<typeof app.Type>()
        .from({ p: "Page" })
        .select(() => ({ editor: createOntology(target) }));
    expect(validateQueryDocument(app, compileQuery(query).document)).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining("Only action assignments") })
    );
});

it("restricts streams to function results and infers the element, never an iterable value", () => {
    const updates = s.stream(s.struct({ text: s.string() }));
    const model = s.ontology({
        objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id: s.integer() } }) },
        functions: {
            complete: s.functionSignature({ parameters: { prompt: s.string() }, returnType: updates }),
        },
    });
    expect(validate(model).kind).toBe("ok");
    expectTypeOf<typeof model.Type.functions.complete.stream>().toEqualTypeOf<true>();
    expectTypeOf<typeof model.Type.functions.complete.returnType>().toEqualTypeOf<{ text: string }>();
    const item = IRType.stream(IRType.string());
    expect(validate({ ...model, types: [{ name: "Saved", type: item }] }).kind).toBe("err");
    for (const type of [item, IRType.list(item), IRType.optional(item)]) {
        const fn = model.functions[0]!;
        expect(
            validate({ ...model, functions: [{ ...fn, parameters: [{ ...fn.parameters[0]!, type }] }] }).kind
        ).toBe("err");
        expect(validate({ ...model, functions: [{ ...fn, returnType: IRType.stream(type) }] }).kind).toBe(
            "err"
        );
    }
    if (false) {
        // @ts-expect-error Stream results cannot be embedded in a value.
        s.list(updates);
        // @ts-expect-error An action needs a persistable return type for receipts.
        s.actionType({ parameters: {}, returnType: updates });
        // @ts-expect-error A stream is not a parameter.
        s.functionSignature({ parameters: { events: updates }, returnType: s.string() });
    }
});

it("gives user() the declared key and the directory type in action programs", () => {
    const model = s.ontology({
        user: s.objectReference("Person", "integer"),
        objectTypes: {
            Person: s.objectType({ primaryKey: "id", properties: { id: s.integer(), name: s.string() } }),
            Log: s.objectType({ primaryKey: "id", properties: { id: s.integer(), author: s.string() } }),
        },
        actionTypes: ({ user, createObject }) => ({
            identify: s.actionType({
                parameters: {},
                program: () => [createObject("Log", { id: user(), author: lookup(user()).name })],
            }),
        }),
    });
    expect(validate(model).kind).toBe("ok");
    const q = queryBuilder<typeof model.Type>();
    const result = q
        .from({ p: "Person" })
        .where(({ p }) => eq(p.id, q.user()))
        .select(() => ({ id: q.user() }));
    expectTypeOf<QueryResult<typeof result>>().toEqualTypeOf<{ id: number }[]>();
    expect(validateQueryDocument(model, compileQuery(result).document)).toEqual([]);
    expect(validate({ ...model, user: undefined }).kind).toBe("err");
    expect(validate({ ...model, user: IRType.boolean({}) }).kind).toBe("err");
    expect(validate({ ...model, context: { type: s.struct({ user: s.integer() }).ir } }).kind).toBe("err");
});

it("shares conditions between expression CASE and nested atomic edits", () => {
    const ir = s.ontology({
        objectTypes: {
            Task: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), done: s.boolean(), title: s.string() },
            }),
        },
        actionTypes: ({ objectReference }) => ({
            close: s.actionType({
                parameters: { task: objectReference("Task"), remove: s.boolean() },
                program: ({ task, remove }) => {
                    const done = lookup(task).done;
                    return [
                        chooseEdits(
                            {
                                when: done,
                                then: () => [chooseEdits({ when: remove, then: () => [deleteObject(task)] })],
                            },
                            {
                                else: () => [
                                    updateObject(task, {
                                        done: true,
                                        title: caseWhen({ when: remove, then: "Archived" }, { else: "Done" }),
                                    }),
                                ],
                            }
                        ),
                    ];
                },
            }),
        }),
    });
    expect(validate(ir)).toMatchObject({ kind: "ok" });
    expect(ir.actionTypes[0]?.program?.edits).toMatchObject([
        {
            kind: "if",
            value: {
                condition: { kind: "getAt" },
                then: [{ kind: "if", value: { then: [{ kind: "deleteObject" }], else: [] } }],
                else: [
                    {
                        kind: "updateObject",
                        value: {
                            values: [
                                { property: ["done"] },
                                { property: ["title"], value: { kind: "case" } },
                            ],
                        },
                    },
                ],
            },
        },
    ]);
    if (false) {
        // @ts-expect-error Conditions must be boolean
        chooseEdits({ when: "yes", then: () => [] });
        // @ts-expect-error A branch produces edits
        chooseEdits({ when: true, then: () => [123] });
    }
});
