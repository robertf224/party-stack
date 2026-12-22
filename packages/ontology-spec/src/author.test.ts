import { describe, expect, expectTypeOf, it } from "vitest";
import { compileQuery, queryBuilder, eq, type QueryInputs } from "./query/index.js";
import { schema as s, o, validate } from "./index.js";
import type { attachment, timestamp } from "./utils/values.js";

describe("schema authoring", () => {
    const address = s.named("Address", s.struct({ city: s.string(), line2: s.optional(s.string()) }));
    const photo = s.image("image/png", "image/jpeg");
    const ontology = s.ontology({
        objects: {
            User: s.objectType(
                {
                    id: s.field(s.string(), { id: "key" }),
                    status: s.enumeration("active", "disabled"),
                    avatar: s.optional(photo),
                    address,
                },
                { primaryKey: "id" }
            ),
            Task: s.objectType(
                { id: s.integer(), ownerId: s.reference("User"), location: address },
                { primaryKey: "id" }
            ),
        },
        links: [
            {
                source: { name: "tasks", objectType: "Task", displayName: "Tasks" },
                target: { name: "owner", objectType: "User", displayName: "Owner" },
                foreignKey: "ownerId",
                cardinality: "many",
            },
        ],
        actions: {
            createTask: s.action(
                {
                    owner: s.reference("User"),
                    title: s.string(),
                    notes: s.optional(s.string()),
                    createdAt: s.withDefault(s.timestamp(), o.Expression.now()),
                },
                { returnType: s.integer() }
            ),
        },
        functions: {
            searchTasks: s.fn(
                { query: s.string(), limit: s.optional(s.integer()) },
                { returnType: s.list(s.reference("Task", "integer")) }
            ),
            images: s.fn({ files: s.list(photo) }, { returnType: photo }),
        },
    });
    type App = typeof ontology.Type;
    it("writes ordinary IR and collects reusable definitions once", () => {
        expect(ontology.types.map((t) => t.name)).toEqual(["Address"]);
        expect(ontology.objectTypes[0]?.properties[0]?.id).toBe("key");
        expect(validate(JSON.parse(JSON.stringify(ontology))).kind).toBe("ok");
        expectTypeOf<App["objectTypes"]["User"]>().toEqualTypeOf<{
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
        expectTypeOf<App["links"]["User"]["tasks"]>().toEqualTypeOf<{
            objectType: "Task";
            cardinality: "many";
        }>();
    });
    it("shares its inputs with typed queries", () => {
        const query = queryBuilder<App>();
        const q = query({ inputs: { status: s.enumeration("active", "disabled") } })
            .from({ u: "User" })
            .where(({ u, $inputs }) => eq(u.status, $inputs.status))
            .select(({ u }) => ({ id: u.id }));
        expectTypeOf<QueryInputs<typeof q>["status"]>().toEqualTypeOf<"active" | "disabled">();
        expect(compileQuery(q).document.inputs?.[0]?.type.kind).toBe("string");
        // @ts-expect-error misspelled field
        query.from({ u: "User" }).select(({ u }) => ({ id: u.other }));
        // @ts-expect-error undeclared primary key
        s.objectType({ id: s.integer() }, { primaryKey: "key" });
        // @ts-expect-error optional keys are not allowed
        s.objectType({ id: s.optional(s.integer()) }, { primaryKey: "id" });
    });
    it("checks the declared key of a reference even through nested types", () => {
        expect(() =>
            s.ontology({
                objects: {
                    Ticket: s.objectType(
                        { id: s.integer(), previous: s.optional(s.reference("Ticket")) },
                        { primaryKey: "id" }
                    ),
                },
            })
        ).toThrow("Expected string key");
    });
    it("accepts compact and record forms of generated union constructors", () => {
        expect(o.list(o.string())).toEqual(o.list({ elementType: o.string({}) }));
        expect(o.string()).toEqual(o.string({}));
        const status = s.string({ constraint: o.StringConstraint.enum([{ value: "done", label: "Done" }]) });
        expectTypeOf<typeof status.Type>().toEqualTypeOf<"done">();
        expect(o.ref("User")).toEqual(o.ref({ name: "User" }));
        expect(o.struct([])).toEqual(o.struct({ fields: [] }));
        const type = o.optional(o.integer());
        expect(type.value.type.kind).toBe("integer");
        expectTypeOf(type.value.type.kind).toEqualTypeOf<"integer">();
    });
});
