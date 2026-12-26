import { BackendError } from "@party-stack/ontology-backend";
import { actionExpressions } from "@party-stack/ontology-backend/actions";
import { Type, Expression as IRExpression } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { OwnedReadTransaction } from "@party-stack/ontology-backend/owned";
import type { Expression, OntologyIR } from "@party-stack/ontology-spec";

type ExpressionReplay = NonNullable<ActionRequest["replay"]>;
const failure = (cause: unknown) =>
    cause instanceof BackendError
        ? cause
        : new BackendError({
              operation: "expression.evaluate",
              kind: "Internal",
              retryable: false,
              message: "Expression evaluation failed.",
              cause,
          });
const attempt = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: failure });
const fixture = (data: Record<string, { id: string; [name: string]: unknown }[]>): OwnedReadTransaction => ({
    get: (name, key) => Effect.succeed(data[name]?.find((row) => row.id === key)),
    loadSubset: (name, scan) =>
        Effect.succeed(
            evaluateQuery(
                (data[name] ?? []).map((value) => ({ key: value.id, value })),
                scan
            )
        ),
});
const evaluateExpression = (options: {
    readonly ir: OntologyIR;
    readonly actionTypeName: string;
    readonly expression: Expression;
    readonly replay?: ExpressionReplay;
    readonly location?: readonly (string | number)[];
    readonly resolveParameter: (name: string) => Promise<unknown>;
    readonly context: Record<string, unknown>;
    readonly tx: OwnedReadTransaction;
}): Promise<unknown> =>
    Effect.runPromise(
        actionExpressions({
            ir: options.ir,
            tx: options.tx,
            request: {
                id: options.replay?.seed ?? "expression",
                name: options.actionTypeName,
                parameters: {},
                replay: options.replay,
            },
            context: options.context,
            resolveParameter: (name) => attempt(() => options.resolveParameter(name)),
        }).evaluate(options.expression, options.location)
    );

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "User",
            displayName: "User",
            pluralDisplayName: "Users",
            primaryKey: "id",
            properties: [
                {
                    name: "id",
                    displayName: "ID",
                    type: Type.string({}),
                },
                {
                    name: "name",
                    displayName: "Name",
                    type: Type.string({}),
                },
            ],
        },
    ],
    actionTypes: [
        {
            name: "assign",
            displayName: "Assign",
            parameters: [
                {
                    name: "user",
                    displayName: "User",
                    type: Type.objectReference({
                        objectType: "User",
                    }),
                },
                {
                    name: "entries",
                    displayName: "Entries",
                    type: Type.list({
                        elementType: Type.struct({
                            fields: [
                                {
                                    name: "code",
                                    displayName: "Code",
                                    type: Type.string({}),
                                },
                            ],
                        }),
                    }),
                },
            ],
            logic: [],
        },
    ],
};

describe("evaluateExpression", () => {
    it("resolves explicit object lookups through the read transaction", async () => {
        const users = [{ id: "user-1", name: "Ada" }];
        await expect(
            evaluateExpression({
                ir,
                actionTypeName: "assign",
                expression: {
                    kind: "getAt",
                    value: {
                        source: {
                            kind: "lookup",
                            value: {
                                reference: {
                                    kind: "inputReference",
                                    value: { name: "user" },
                                },
                            },
                        },
                        path: ["name"],
                    },
                },
                resolveParameter: () => Promise.resolve("user-1"),
                context: {},
                tx: fixture({ User: users }),
            })
        ).resolves.toBe("Ada");
    });

    it("fetches an explicit lookup when the referenced object is not loaded", async () => {
        const get = vi.fn(() => Effect.succeed({ id: "user-1", name: "Ada" }));
        await expect(
            evaluateExpression({
                ir,
                actionTypeName: "assign",
                expression: IRExpression.getAt({
                    source: IRExpression.lookup({
                        reference: IRExpression.inputReference({ name: "user" }),
                    }),
                    path: ["name"],
                }),
                resolveParameter: () => Promise.resolve("user-1"),
                context: {},
                tx: { ...fixture({}), get },
            })
        ).resolves.toBe("Ada");
        expect(get).toHaveBeenCalledExactlyOnceWith("User", "user-1");
    });

    it("returns an object-reference input without implicitly loading it", async () => {
        const query = () => {
            throw new Error("Unexpected transaction read.");
        };

        await expect(
            evaluateExpression({
                ir,
                actionTypeName: "assign",
                expression: {
                    kind: "inputReference",
                    value: {
                        name: "user",
                    },
                },
                resolveParameter: () => Promise.resolve("user-1"),
                context: {},
                tx: { get: query, loadSubset: query },
            })
        ).resolves.toBe("user-1");
    });

    it("executes to-one related expressions and explicitly rejects unsupported to-many execution", async () => {
        const projectType = {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                {
                    name: "id",
                    displayName: "ID",
                    type: Type.string({}),
                },
                {
                    name: "ownerId",
                    displayName: "Owner",
                    type: Type.string({}),
                },
            ],
        };
        const linkIr: OntologyIR = {
            ...ir,
            objectTypes: [...ir.objectTypes, projectType],
            linkTypes: [
                {
                    id: "projectOwner",
                    source: {
                        objectType: "Project",
                        name: "projects",
                        displayName: "Projects",
                    },
                    target: {
                        objectType: "User",
                        name: "owner",
                        displayName: "Owner",
                    },
                    foreignKey: "ownerId",
                    cardinality: "many",
                },
            ],
            actionTypes: [
                {
                    ...ir.actionTypes[0]!,
                    parameters: [
                        ...ir.actionTypes[0]!.parameters,
                        {
                            name: "project",
                            displayName: "Project",
                            type: Type.objectReference({
                                objectType: "Project",
                            }),
                        },
                    ],
                },
            ],
        };
        const users = [{ id: "user-1", name: "Ada" }];
        const projects = [{ id: "project-1", ownerId: "user-1" }];
        await expect(
            evaluateExpression({
                ir: linkIr,
                actionTypeName: "assign",
                expression: IRExpression.getAt({
                    source: IRExpression.related({
                        source: IRExpression.lookup({
                            reference: IRExpression.inputReference({
                                name: "project",
                            }),
                        }),
                        link: "owner",
                    }),
                    path: ["name"],
                }),
                resolveParameter: () => Promise.resolve("project-1"),
                context: {},
                tx: fixture({
                    User: users,
                    Project: projects,
                }),
            })
        ).resolves.toBe("Ada");

        await expect(
            evaluateExpression({
                ir: linkIr,
                actionTypeName: "assign",
                expression: IRExpression.related({
                    source: IRExpression.lookup({
                        reference: IRExpression.inputReference({ name: "user" }),
                    }),
                    link: "projects",
                }),
                resolveParameter: () => Promise.resolve("user-1"),
                context: {},
                tx: fixture({ User: users, Project: projects }),
            })
        ).rejects.toThrow("not supported in action execution yet");
    });

    it("maps list elements into constructed structs", async () => {
        await expect(
            evaluateExpression({
                ir,
                actionTypeName: "assign",
                expression: IRExpression.map({
                    source: IRExpression.inputReference({
                        name: "entries",
                    }),
                    binding: "entry",
                    body: IRExpression.struct({
                        fields: [
                            {
                                name: "renamedCode",
                                value: IRExpression.getAt({
                                    source: IRExpression.localReference({
                                        name: "entry",
                                    }),
                                    path: ["code"],
                                }),
                            },
                            {
                                name: "actor",
                                value: IRExpression.contextReference({
                                    name: "user",
                                }),
                            },
                        ],
                    }),
                }),
                resolveParameter: (name) =>
                    Promise.resolve(name === "entries" ? [{ code: "alpha" }, { code: "beta" }] : undefined),
                context: { user: "user-1" },
                tx: fixture({}),
            })
        ).resolves.toEqual([
            {
                renamedCode: "alpha",
                actor: "user-1",
            },
            {
                renamedCode: "beta",
                actor: "user-1",
            },
        ]);
    });

    it("preserves an undefined optional map source", async () => {
        const optionalIr = structuredClone(ir);
        const entries = optionalIr.actionTypes[0]!.parameters.find((p) => p.name === "entries")!;
        entries.type = Type.optional({ type: entries.type });
        await expect(
            evaluateExpression({
                ir: optionalIr,
                actionTypeName: "assign",
                expression: IRExpression.map({
                    source: IRExpression.inputReference({
                        name: "entries",
                    }),
                    binding: "entry",
                    body: IRExpression.localReference({
                        name: "entry",
                    }),
                }),
                resolveParameter: () => Promise.resolve(undefined),
                context: {},
                tx: fixture({}),
            })
        ).resolves.toBeUndefined();
    });
});

it("replay fixes nested body UUIDs and time while keeping map items and expression locations distinct", async () => {
    const expression = IRExpression.map({
        source: IRExpression.literal({
            type: Type.list({ elementType: Type.string({}) }),
            value: ["a", "b"],
        }),
        binding: "item",
        body: IRExpression.struct({
            fields: [
                { name: "id", value: IRExpression.uuid({}) },
                { name: "otherId", value: IRExpression.uuid({}) },
                { name: "time", value: IRExpression.now({}) },
            ],
        }),
    });
    const options = {
        ir,
        actionTypeName: "assign",
        expression,
        context: {},
        tx: fixture({}),
        resolveParameter: async () => undefined,
        replay: { now: "2026-10-21T00:00:00Z", seed: "action-one" },
        location: ["logic", 0],
    };
    const first = (await evaluateExpression(options)) as {
        id: string;
        otherId: string;
        time: { toString(): string };
    }[];
    const second = await evaluateExpression(options);
    expect(second).toEqual(first);
    expect(new Set(first.flatMap((row) => [row.id, row.otherId])).size).toBe(4);
    expect(first.map((row) => row.time.toString())).toEqual(["2026-10-21T00:00:00Z", "2026-10-21T00:00:00Z"]);
    expect(
        await evaluateExpression({ ...options, replay: { ...options.replay, seed: "action-two" } })
    ).not.toEqual(first);
});
