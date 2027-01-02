import { projectValidationIssue } from "@party-stack/ontology-backend";
import { Expression, schema as s } from "@party-stack/ontology-spec";
import { gte, literal, lt, now } from "@party-stack/ontology-spec/expression";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { projectOntologyBackend } from "./authorization.js";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { errorContext } from "./errorProjection.js";

test("only declared diagnostics whose inputs and paths survive projection are public", () => {
    const ir = s.ontology({
        objectTypes: {},
        actionTypes: {
            send: s.actionType({
                parameters: {
                    n: s.integer({
                        checks: [{ test: (v) => gte(v, 0), code: "Size", message: "Use a positive size." }],
                    }),
                    cap: s.integer(),
                },
                checks: [
                    {
                        test: ({ n, cap }) => lt(n, cap),
                        code: "Secret",
                        message: "Private cap.",
                        path: ["n"],
                    },
                    { test: ({ n }) => lt(n, 42), code: "Public", message: "Enter less than 42." },
                    { test: ({ n }) => lt(n, 45), message: "Over quota." },
                    { test: ({ n }) => gte(n, 1), message: "At least one." },
                ],
            }),
        },
    });
    const visible = projectOntologyDefinition({
        ir,
        allowedObjectTypeProperties: {},
        fixedActionParameterValues: { send: { cap: Expression.literal({ value: 20 }) } },
    });
    expect(visible.actionTypes[0]?.checks?.map((c) => c.code)).toEqual(["Public", undefined, undefined]);
    const context = errorContext({ ir: visible }, "send");
    const injected = {
        message: "provider leaked private data",
        category: "custom",
        source: "submission",
    } as const;
    expect(projectValidationIssue({ ...injected, message: "Over quota." }, context)?.message).toBe(
        "Over quota."
    );
    expect(projectValidationIssue(injected, context)).toBeUndefined();
    expect(projectValidationIssue({ ...injected, code: "Secret", path: ["n"] }, context)).toBeUndefined();
    expect(projectValidationIssue({ ...injected, code: "Public" }, context)).toMatchObject({
        message: "Enter less than 42.",
    });
    expect(
        projectValidationIssue({ ...injected, source: "parameter", path: ["n"], code: "Size" }, context)
    ).toMatchObject({ message: "Use a positive size." });
    expect(
        projectValidationIssue({ ...injected, source: "parameter", path: ["cap"], code: "Size" }, context)
    ).toBeUndefined();
});

test("projected upstream actions check and forward the same default values", async () => {
    const ir = s.ontology({
        objectTypes: {},
        actionTypes: {
            reserve: s.actionType({
                parameters: {
                    size: { type: s.integer(), defaultValue: literal(3) },
                    at: { type: s.timestamp(), defaultValue: now() },
                    capacity: s.integer(),
                },
                checks: [{ test: ({ capacity, size }) => gte(capacity, size), code: "Capacity" }],
            }),
        },
    });
    const calls: Record<string, unknown>[] = [];
    const { backend } = await Effect.runPromise(
        projectOntologyBackend({
            ir,
            surface: ir,
            context: {},
            backend: {
                name: "reservations",
                sourceId: "reservations",
                supportsIdempotency: false,
                execute: () => Effect.die("Unexpected query"),
                executeFunction: () => Effect.die("Unexpected function"),
                applyAction: ({ parameters, id }) => {
                    calls.push(parameters);
                    return Effect.succeed({ operationId: id, outcome: "committed" });
                },
            },
        })
    );
    const replay = { seed: "reserve", now: "2026-09-17T20:21:00Z" };
    const apply = (capacity: number) =>
        backend.applyAction({ id: String(capacity), name: "reserve", parameters: { capacity }, replay });
    expect(await Effect.runPromise(backend.validateAction!("reserve", { capacity: 4 }))).toEqual({
        certain: false,
    });
    expect(await Effect.runPromise(Effect.result(apply(2)))).toMatchObject({
        _tag: "Failure",
        failure: { kind: "ValidationFailed", issues: [{ code: "Capacity" }] },
    });
    await Effect.runPromise(apply(4));
    expect(calls).toEqual([{ size: 3, capacity: 4, at: expect.anything() }]);
    expect(String(calls[0]!.at)).toBe(replay.now);
});
