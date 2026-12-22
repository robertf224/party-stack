import { describe, expect, expectTypeOf, it } from "vitest";
import { compileQuery, now, queryBuilder, eq, type QueryInputs } from "./query/index.js";
import { schema as s, Type as IRType, StringConstraint, validate } from "./index.js";
import type { attachment, timestamp } from "./utils/values.js";

describe("schema authoring", () => {
    const address = s.named("Address", s.struct({ city: s.string(), line2: s.optional(s.string()) }));
    const photo = s.image(["image/png", "image/jpeg"]);
    const ontology = s.ontology({
        objectTypes: {
            User: s.objectType({
                properties: {
                    id: s.property({ type: s.string(), id: "key" }),
                    status: s.enumOf(["active", "disabled"]),
                    avatar: s.optional(photo),
                    address,
                },
                primaryKey: "id",
            }),
            Task: s.objectType({
                properties: { id: s.integer(), ownerId: s.objectReference("User"), location: address },
                primaryKey: "id",
            }),
        },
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
                    createdAt: s.parameter({ type: s.timestamp(), defaultValue: now() }),
                },
                returnType: s.integer(),
            }),
        },
        functions: {
            searchTasks: s.functionType({
                parameters: { query: s.string(), limit: s.optional(s.integer()) },
                returnType: s.list(s.objectReference("Task", "integer")),
            }),
            images: s.functionType({ parameters: { files: s.list(photo) }, returnType: photo }),
        },
    });
    type App = typeof ontology.Type;
    it("writes ordinary IR and collects reusable definitions once", () => {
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
    it("shares its inputs with typed queries", () => {
        const query = queryBuilder<App>();
        const q = query({ inputs: { status: s.enumOf(["active", "disabled"]) } })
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
        expect(IRType.ref("User")).toEqual(IRType.ref({ name: "User" }));
        expect(IRType.struct([])).toEqual(IRType.struct({ fields: [] }));
        const type = IRType.optional(IRType.integer());
        expect(type.value.type.kind).toBe("integer");
        expectTypeOf(type.value.type.kind).toEqualTypeOf<"integer">();
    });
});

it("compiles typed action programs with numeric named keys and literal lists", async () => {
    const { updateObject, deleteObject } = await import("./program.js");
    const { cast } = await import("./expression.js");
    const id = s.named("TaskId", s.integer());
    const objects = {
        Task: s.objectType({
            primaryKey: "id",
            properties: { id, tags: s.list(s.string()), priority: s.integer() },
        }),
    };
    const tasks = s.ontology({
        objectTypes: objects,
        actionTypes: ({ objectReference, createObject }) => ({
            add: s.actionType({
                parameters: { id },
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
    expect(tasks.actionTypes[0]?.logic[0]).toMatchObject({
        kind: "createObject",
        value: {
            values: [
                { property: ["id"] },
                { property: ["tags"], value: { kind: "literal", value: { value: [] } } },
                { property: ["priority"] },
            ],
        },
    });
    expect(tasks.actionTypes[1]?.logic[0]).toMatchObject({
        kind: "updateObject",
        value: {
            values: [
                { property: ["tags"], value: { kind: "literal", value: { value: ["work", "urgent"] } } },
                { property: ["priority"], value: { kind: "cast" } },
            ],
        },
    });
    expect(tasks.actionTypes[2]?.logic[0]).toEqual({
        kind: "deleteObject",
        value: { object: { name: "task" } },
    });
    function invalidPrograms() {
        s.ontology({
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
        s.parameter({ type: s.integer(), defaultValue: now() });
    }
    void invalidPrograms;
});
