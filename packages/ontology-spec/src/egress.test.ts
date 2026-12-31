import { it, expect, expectTypeOf } from "vitest";
import { deriveEgress } from "./program.js";
import { exprIr, literal, type Expr } from "./query/index.js";
import { coalesce, selectField, validateQueryDocument } from "./query/ir.js";
import {
    compileRecord,
    egress,
    Expression,
    recordExpression,
    restrictEgress,
    schema as s,
    validate,
    type EgressOptions,
    type EgressReference,
} from "./index.js";

it("captures the forwarding action and preserves it when an import narrows the grant", () => {
    const source = { objectType: "Account", property: "access" };
    const handler = { javascript: "source", export: "sign", source };
    const grant = egress("https://service.example/api", {
        handler,
        requestHeaders: ["authorization"],
        methods: ["GET", "POST"],
        webSocket: true,
    });
    source.property = "other";
    handler.export = "other";
    expect(restrictEgress(grant, {})).toEqual(grant);
    const limited = restrictEgress(grant, {
        methods: ["GET"],
        pathPrefix: "/api/profile",
    });
    expect(limited).toEqual({
        origin: "https://service.example",
        methods: ["GET"],
        pathPrefix: "/api/profile",
        handler: {
            javascript: "source",
            export: "sign",
            source: { objectType: "Account", property: "access" },
        },
        requestHeaders: ["authorization"],
    });
    expect(() => restrictEgress(limited, { methods: ["POST"] })).toThrow(/grant/);
    expect(() => restrictEgress(limited, { pathPrefix: "/api" })).toThrow(/grant/);
    expect(() => restrictEgress(limited, { webSocket: true })).toThrow(/grant/);
});

it("keeps destination limits off stored handles", () => {
    const property = s.struct({ access: s.egressReference("saved") });
    expect(property.ir).toMatchObject({
        kind: "struct",
        value: {
            fields: [{ name: "access", type: { kind: "egressReference", value: { egress: "saved" } } }],
        },
    });
    expect(JSON.stringify(property.ir)).not.toContain("limits");
    if (false) {
        // @ts-expect-error Only a module or instance input can narrow a supplied grant.
        s.struct({ access: s.egressReference({ methods: ["GET"] }) });
    }
});

it("derives an approval only for the named slot in an action assignment", () => {
    const access = deriveEgress("saved");
    expectTypeOf(access).toEqualTypeOf<Expr<EgressReference<"saved">>>();
    expect(access[exprIr]).toStrictEqual({ kind: "deriveEgress", value: { egress: "saved" } });
    for (const slot of ["", " ", " saved"]) expect(() => deriveEgress(slot)).toThrow(/binding name/);
    // @ts-expect-error The slot is fixed in the program and cannot be a runtime expression.
    expect(() => deriveEgress(literal("saved"))).toThrow(/binding name/);

    const app = s.ontology({
        objectTypes: {
            Account: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), access: s.egressReference("saved") },
            }),
        },
        actionTypes: ({ createObject }) => ({
            connect: s.actionType({
                parameters: {},
                program: () => [createObject("Account", { id: "a", access })],
            }),
        }),
    });
    const edit = app.actionTypes[0]!.program!.edits[0]!;
    if (edit.kind !== "createObject") throw new Error("Expected a create edit.");
    const assignment = edit.value.values.find((item) => item.property[0] === "access")!;
    expect(assignment.value).toEqual(access[exprIr]);
    for (const value of [
        Expression.deriveEgress("other"),
        Expression.deriveEgress({ egress: "saved", origin: "https://other.example" }),
        Expression.deriveEgress({ egress: "saved", methods: ["POST"] }),
        coalesce(access[exprIr], Expression.deriveEgress("other")),
        coalesce(literal(null)[exprIr], access[exprIr], Expression.deriveEgress("other")),
    ]) {
        assignment.value = value;
        expect(validate(app).kind).toBe("err");
    }
});

it("rejects egress issuance in defaults, nested queries and record projections", () => {
    const value = deriveEgress("saved");
    expect(() =>
        s.ontology({
            actionTypes: {
                connect: s.actionType({
                    parameters: { access: { type: s.egressReference("saved"), defaultValue: value } },
                }),
            },
        })
    ).toThrow(/Only action assignments/);
    const expression = coalesce(literal(null)[exprIr], value[exprIr]);
    const query = { select: [selectField("access", expression)] };
    expect(validateQueryDocument(s.ontology({}), query)).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining("Only action assignments") })
    );
    expect(() => compileRecord(recordExpression({ access: expression }))).toThrow(/deriveEgress/);
});

it("rejects malformed handlers and authority supplied as an import constraint", () => {
    const grant = (options: EgressOptions) => egress("https://service.example", options);
    for (const handler of [
        null,
        false,
        {},
        { actionType: "sign" },
        { javascript: "source", export: " " },
        { javascript: "source", export: "sign", source: { objectType: "User" } },
        { javascript: "source", export: "sign", source: { objectType: "User", property: " " } },
        {
            javascript: "source",
            export: "sign",
            source: { objectType: "User", property: "access", key: "unrelated" },
        },
        { javascript: "source", export: "sign", target: "other" },
    ]) {
        expect(() => grant({ handler } as EgressOptions)).toThrow(/handler/);
    }
    // @ts-expect-error An imported capability cannot choose its own authority.
    expect(() => s.egressReference({ handler: { actionType: "sign" } })).toThrow(/requirement/);
    // @ts-expect-error An import cannot bypass its issuer's header policy.
    expect(() => s.egressReference({ requestHeaders: ["authorization"] })).toThrow(/requirement/);
    expect(() => grant({ requestHeaders: ["cookie"] })).toThrow(/headers/);
});
