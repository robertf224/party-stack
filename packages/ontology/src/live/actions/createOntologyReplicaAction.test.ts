import { resolveReadActionParameters } from "@party-stack/ontology-backend/actions";
import { Type, Expression, type OntologyIR } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it, vi } from "vite-plus/test";
import { createOntologyReplicaAction } from "./createOntologyReplicaAction.js";
import type { OntologyEffects } from "../effects.js";

const action: OntologyIR["actionTypes"][number] = {
    name: "resolveDefaults",
    displayName: "Resolve defaults",
    parameters: [
        {
            name: "chained",
            displayName: "Chained",
            type: Type.string({}),
            defaultValue: Expression.inputReference({
                name: "base",
            }),
        },
        {
            name: "base",
            displayName: "Base",
            type: Type.string({}),
            defaultValue: Expression.literal({
                value: "base",
            }),
        },
        {
            name: "actor",
            displayName: "Actor",
            type: Type.string({}),
            defaultValue: Expression.contextReference({
                name: "actor",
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
        {
            name: "mapped",
            displayName: "Mapped",
            type: Type.list({
                elementType: Type.struct({
                    fields: [
                        {
                            name: "label",
                            displayName: "Label",
                            type: Type.string({}),
                        },
                    ],
                }),
            }),
            defaultValue: Expression.map({
                source: Expression.inputReference({
                    name: "entries",
                }),
                binding: "entry",
                body: Expression.struct({
                    fields: [
                        {
                            name: "label",
                            value: Expression.getAt({
                                source: Expression.localReference({
                                    name: "entry",
                                }),
                                path: ["code"],
                            }),
                        },
                    ],
                }),
            }),
        },
        {
            name: "user",
            displayName: "User",
            type: Type.objectReference({
                objectType: "User",
            }),
        },
        {
            name: "userName",
            displayName: "User name",
            type: Type.string({}),
            defaultValue: Expression.getAt({
                source: Expression.lookup({
                    reference: Expression.inputReference({
                        name: "user",
                    }),
                }),
                path: ["profile", "name"],
            }),
        },
        {
            name: "id",
            displayName: "ID",
            type: Type.string({}),
            defaultValue: Expression.uuid({}),
        },
        {
            name: "createdAt",
            displayName: "Created at",
            type: Type.timestamp({}),
            defaultValue: Expression.now({}),
        },
    ],
    logic: [],
};

const ir: OntologyIR = {
    types: [],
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
                    name: "profile",
                    displayName: "Profile",
                    type: Type.struct({
                        fields: [
                            {
                                name: "name",
                                displayName: "Name",
                                type: Type.string({}),
                            },
                        ],
                    }),
                },
            ],
        },
    ],
    linkTypes: [],
    actionTypes: [action],
    functions: [],
};

const native: OntologyEffects["actions"][string] = Object.assign(vi.fn(), {
    resolveParameters: (parameters: Record<string, unknown>) =>
        resolveReadActionParameters({
            ir,
            name: action.name,
            parameters,
            context: { actor: "user-1" },
            read: {
                get: () => Effect.succeed({ id: "user-1", profile: { name: "Ada" } }),
                loadSubset: () => Effect.succeed([]),
            },
        }),
    validate: vi.fn(),
    validateDraft: vi.fn(),
    enqueue: vi.fn(),
});
const liveAction = createOntologyReplicaAction(native, Effect.runPromise);

describe("OntologyReplicaAction.resolveParameters", () => {
    it("resolves defaults from partial parameters", async () => {
        const resolved = await liveAction.resolveParameters({
            entries: [{ code: "alpha" }],
            user: "user-1",
        });

        expect(resolved).toMatchObject({
            base: "base",
            chained: "base",
            actor: "user-1",
            entries: [{ code: "alpha" }],
            mapped: [{ label: "alpha" }],
            user: "user-1",
            userName: "Ada",
        });
        expect(resolved.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        expect(resolved.createdAt).toBeInstanceOf(Temporal.Instant);
    });

    it("keeps supplied values instead of evaluating defaults", async () => {
        const createdAt = Temporal.Instant.from("2026-09-08T12:00:00Z");
        const supplied = {
            base: "supplied base",
            chained: "supplied chained",
            actor: "supplied actor",
            entries: [{ code: "input" }],
            mapped: [{ label: "supplied mapping" }],
            user: "user-1",
            userName: "supplied name",
            id: "supplied-id",
            createdAt,
        };

        await expect(liveAction.resolveParameters(supplied)).resolves.toEqual(supplied);
    });
});

describe("OntologyReplicaAction submission", () => {
    it("submits provided parameters without resolving defaults", async () => {
        const submit = vi.fn((_parameters: Record<string, unknown>) => Effect.succeed({}));
        const actionWithDefaults = createOntologyReplicaAction(
            Object.assign(submit, {
                resolveParameters: vi.fn(),
                validate: vi.fn(),
                validateDraft: vi.fn(),
                enqueue: vi.fn(),
            }),
            Effect.runPromise
        );
        const provided = {
            entries: [{ code: "alpha" }],
            user: "user-1",
        };

        await actionWithDefaults(provided);

        expect(submit.mock.calls[0]?.[0]).toEqual(provided);
    });
});
