import { createOntologyClient } from "@party-stack/foundry-client";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { eq } from "@party-stack/ontology-spec/query";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { convertFoundryMetaActionType } from "../meta/convertMetaActionType.js";
import { compileFoundrySubmissionCriteria } from "../meta/submissionCriteria.js";
import { updateFoundrySubmissionCriteria } from "./criteriaUpdate.js";
import { foundryTarget } from "./index.js";
import type { ActionTypeOmsMetadata } from "../meta/loadActionTypeOmsMetadata.js";
import type { ActionTypeFullMetadata } from "@osdk/foundry.ontologies";

const access = vi.hoisted(() => vi.fn());
vi.mock("@party-stack/connect", async (original) => ({
    ...(await original<typeof import("@party-stack/connect")>()),
    makeConnectManager: () => Effect.succeed({}),
    acquireConfiguredConnection: access,
}));

const ontologyRid = "ri.ontology.main.ontology.notes";
const actionTypeRid = "ri.actions.main.action-type.create-note";
const ontologyBranchRid = "ri.ontology.main.branch.staging";
const expectedOntologyVersion = "v1";
const message = "Choose the draft category.";
const contract = s.ontology({
    id: "Notes",
    actionTypes: {
        createNote: s.actionType({
            parameters: { category: s.string() },
            checks: [{ code: "Draft", message, test: ({ category }) => eq(category, "draft") }],
        }),
    },
});
const action = contract.actionTypes[0]!;
const options = {
    dryRun: false,
    actions: [{ action, actionTypeRid }],
    ontologyBranchRid,
    expectedOntologyVersion,
};
const none = { type: "none", none: {} };
const criterion = {
    condition: {
        type: "comparison",
        comparison: {
            left: { type: "parameterId", parameterId: "category" },
            operator: "EQUALS",
            right: { type: "staticValue", staticValue: { type: "string", string: "draft" } },
        },
    },
    displayMetadata: { failureMessage: message, typeClasses: [{ kind: "party-stack.check", name: "Draft" }] },
};

function loaded(rid = actionTypeRid, apiName = "create-note") {
    return {
        ontologyRid,
        ontologyVersion: expectedOntologyVersion,
        resolvedBranch: { type: "nonDefault", nonDefault: { rid: ontologyBranchRid } },
        actionType: {
            metadata: {
                rid,
                apiName,
                version: "a1",
                entities: { typeGroups: ["note-group"] },
                status: { type: "active", active: {} },
                displayMetadata: {
                    displayName: "Create note",
                    description: "Save a new note",
                    typeClasses: [],
                    applyingMessage: [],
                    successMessage: [],
                },
                parameterOrdering: ["category"],
                parameters: {
                    category: {
                        rid: "ri.actions.main.parameter.category",
                        id: "category",
                        type: { type: "string", string: {} },
                    },
                },
            },
            actionTypeLogic: {
                logic: {
                    rules: [
                        {
                            type: "addObjectRule",
                            addObjectRule: {
                                logicRuleRid: "create",
                                objectTypeId: "Note",
                                propertyValues: {
                                    category: { type: "parameterId", parameterId: "category" },
                                },
                                structFieldValues: {},
                            },
                        },
                    ],
                },
                notifications: [],
                validation: {
                    parameterValidations: {
                        category: {
                            conditionalOverrides: [],
                            defaultValidation: {
                                display: { visibility: { type: "editable", editable: {} } },
                                validation: {
                                    required: { type: "required", required: {} },
                                    allowedValues: { type: "text", text: {} },
                                },
                            },
                        },
                    },
                    sectionValidations: {},
                    actionTypeLevelValidation: {
                        ordering: [],
                        rules: {},
                        readAuthorization: none,
                        writeAuthorization: none,
                    },
                },
            },
        },
    };
}

const baseUrl = "https://foundry.example.com";
const oms = baseUrl + "/ontology-metadata/api/ontology";
const loadUrl = oms + "/ontology/bulkLoadEntities";
const dryRunUrl = oms + "/v2/modify/dry-run?ontologyRid=" + ontologyRid;
const applyUrl = oms + "/v2/modify?ontologyRid=" + ontologyRid;

function fixture(
    actionTypes: unknown[],
    {
        review = Response.json({ type: "success", success: {} }),
        receipt = Response.json({
            ontologyVersion: "v2",
            updatedActionTypes: { [actionTypeRid]: loaded().actionType },
        }),
    } = {}
) {
    const calls: { url: string; body: unknown }[] = [];
    const client = createOntologyClient({
        baseUrl,
        ontologyRid,
        fetch: async (input, init) => {
            const request = new Request(input, init);
            expect(request.method).toBe("POST");
            calls.push({ url: request.url, body: await request.json() });
            switch (request.url) {
                case loadUrl:
                    return Response.json({ actionTypes });
                case dryRunUrl:
                    return review.clone();
                case applyUrl:
                    return receipt;
                default:
                    throw new Error("Unexpected OMS URL");
            }
        },
    });
    return { client, calls };
}

test("checks the exact OMS modification first, preserving existing action settings and rule IDs", async () => {
    const row = loaded();
    const { client, calls } = fixture([row]);
    await expect(updateFoundrySubmissionCriteria(client, options)).resolves.toMatchObject({
        ontologyVersion: "v2",
        changed: true,
    });
    expect(calls.map((r) => r.url)).toEqual([loadUrl, dryRunUrl, applyUrl]);
    expect(calls[0]!.body).toMatchObject({
        loadRedacted: false,
        fallBackToOwningBranch: false,
        actionTypes: [
            {
                rid: actionTypeRid,
                versionReference: { type: "ontologyBranch", ontologyBranch: ontologyBranchRid },
            },
        ],
    });
    expect(calls[1]!.body).toEqual({ modificationRequest: calls[2]!.body });
    const { metadata } = row.actionType;
    expect(calls[2]!.body).toMatchObject({
        ontologyBranchRid,
        expectedOntologyVersion,
        shouldDeploy: false,
        actionTypesToUpdate: {
            [actionTypeRid]: {
                apiName: metadata.apiName,
                displayMetadata: metadata.displayMetadata,
                status: metadata.status,
                typeGroups: [{ type: "rid", rid: "note-group" }],
                parameterOrdering: ["category"],
                parametersToCreate: {},
                parametersToUpdate: {},
                parametersToDelete: [],
                logic: {
                    rules: [
                        {
                            type: "addObjectRule",
                            addObjectRule: {
                                objectTypeId: "Note",
                                logicRuleIdentifier: { type: "rid", rid: "create" },
                                propertyValues: {
                                    category: { type: "parameterId", parameterId: "category" },
                                },
                                structFieldValues: {},
                                structFieldValuesV2: {},
                            },
                        },
                    ],
                },
                readAuthorization: none,
                writeAuthorization: none,
                validationsToCreate: { check0: criterion },
                validationsToUpdate: {},
                validationsToDelete: [],
                validationsOrdering: [
                    { type: "validationRuleIdInRequest", validationRuleIdInRequest: "check0" },
                ],
            },
        },
    });
});

test("reviews a batch in one dry run without applying it", async () => {
    const second = "ri.actions.main.action-type.other";
    const { client, calls } = fixture([loaded(), loaded(second, "other")]);
    await expect(
        updateFoundrySubmissionCriteria(client, {
            ...options,
            dryRun: true,
            actions: [
                ...options.actions,
                { actionTypeRid: second, action: { ...action, name: "other", id: "other" } },
            ],
        })
    ).resolves.toMatchObject({
        ontologyVersion: "v1",
        changed: true,
        changes: [
            { actionTypeRid, create: ["Draft"], update: [], remove: [] },
            { actionTypeRid: second, create: ["Draft"] },
        ],
    });
    expect(calls.map((r) => r.url)).toEqual([loadUrl, dryRunUrl]);
    expect(calls[1]!.body).toMatchObject({
        modificationRequest: {
            actionTypesToUpdate: {
                [actionTypeRid]: { apiName: "create-note" },
                [second]: { apiName: "other" },
            },
        },
    });
});

test("skips a matching rule, never prunes an unmanaged rule", async () => {
    const row = loaded();
    Object.assign(row.actionType.actionTypeLogic.validation.actionTypeLevelValidation, {
        ordering: ["native", "managed"],
        rules: {
            native: {
                condition: { type: "true", true: {} },
                displayMetadata: { typeClasses: [], failureMessage: "Native rule" },
            },
            managed: criterion,
        },
    });
    const { client, calls } = fixture([row]);
    await expect(updateFoundrySubmissionCriteria(client, options)).resolves.toMatchObject({
        ontologyVersion: "v1",
        changed: false,
    });
    expect(calls.map((r) => r.url)).toEqual([loadUrl]);
});

test("rejects duplicate targets and missing pins before loading", async () => {
    const { client, calls } = fixture([]);
    for (const bad of [
        { actions: [...options.actions, ...options.actions] },
        { ontologyBranchRid: " " },
        { expectedOntologyVersion: "" },
    ]) {
        await expect(updateFoundrySubmissionCriteria(client, { ...options, ...bad })).rejects.toThrow(
            "require a branch"
        );
    }
    expect(calls).toEqual([]);
});

test("refuses stale, hidden, misdirected or non-round-trippable actions before proposing edits", async () => {
    const row = loaded();
    const { actionTypeLogic } = row.actionType;
    const queries = [
        [],
        [null],
        [{ ...row, ontologyRid: "other" }],
        [{ ...row, ontologyVersion: "later" }],
        [{ ...row, resolvedBranch: { type: "default", default: {} } }],
        [{ ...row, resolvedBranch: { type: "nonDefault", nonDefault: { rid: "other" } } }],
        [loaded("wrong")],
        [loaded(actionTypeRid, "wrong")],
        ...["readAuthorization", "writeAuthorization"].flatMap((field) =>
            ["redacted", "markingIds"].map((type) => {
                const result = loaded();
                Object.assign(result.actionType.actionTypeLogic.validation.actionTypeLevelValidation, {
                    [field]: { type, [type]: [] },
                });
                return [result];
            })
        ),
        ...[
            { notifications: [{}] },
            { logic: { rules: [{ type: "addInterfaceRule" }] } },
            { webhooks: { asynchronousPostWritebackWebhooks: [{}] } },
            { effects: { synchronousPreWritebackEffect: {} } },
        ].map((settings) => [
            {
                ...row,
                actionType: { ...row.actionType, actionTypeLogic: { ...actionTypeLogic, ...settings } },
            },
        ]),
    ];
    for (const rows of queries) {
        const { client, calls } = fixture(rows);
        await expect(updateFoundrySubmissionCriteria(client, options)).rejects.toThrow(
            /Foundry|authorization/
        );
        expect(calls.map((r) => r.url)).toEqual([loadUrl]);
    }
});

test("a rejected or malformed dry run cannot write", async () => {
    for (const review of [
        Response.json({ type: "error", error: { errors: [] } }),
        Response.json({ type: "success" }),
        new Response(null, { status: 409 }),
    ]) {
        const { client, calls } = fixture([loaded()], { review });
        await expect(updateFoundrySubmissionCriteria(client, options)).rejects.toThrow(
            /Foundry|authorization/
        );
        expect(calls.map((r) => r.url)).toEqual([loadUrl, dryRunUrl]);
    }
});

test("never retries with an unpinned version after a conflict or missing receipt", async () => {
    for (const receipt of [
        new Response(null, { status: 409 }),
        Response.json({ ontologyVersion: "v2", updatedActionTypes: {} }),
    ]) {
        const { client, calls } = fixture([loaded()], { receipt });
        await expect(updateFoundrySubmissionCriteria(client, options)).rejects.toThrow(
            /Foundry|authorization/
        );
        expect(calls.map((r) => r.url)).toEqual([loadUrl, dryRunUrl, applyUrl]);
    }
});

const publicAction: ActionTypeFullMetadata = {
    actionType: {
        apiName: "create-note",
        displayName: "Create note",
        rid: actionTypeRid,
        status: "ACTIVE",
        operations: [],
        parameters: {
            category: {
                displayName: "Category",
                required: true,
                typeClasses: [],
                dataType: { type: "string" },
            },
        },
    },
    fullLogicRules: [],
};

function supplemental(): ActionTypeOmsMetadata {
    const { actionType } = loaded();
    Object.assign(actionType.actionTypeLogic.validation.actionTypeLevelValidation, {
        ordering: ["native", "managed"],
        rules: {
            native: {
                condition: { type: "true", true: {} },
                displayMetadata: {
                    typeClasses: [{ kind: "team", name: "Notes" }],
                    failureMessage: "Native rule",
                },
            },
            managed: criterion,
        },
    });
    return {
        actionType: actionType as unknown as ActionTypeOmsMetadata["actionType"],
        propertyApiNamesByParameter: new Map(),
    };
}

test("reads portable criteria by explicit opt-in only and round-trips their native identities", () => {
    const meta = supplemental();
    expect(convertFoundryMetaActionType(publicAction, meta).checks).toBeUndefined();
    const pulled = convertFoundryMetaActionType(publicAction, meta, true);
    expect(pulled.checks).toEqual([
        { code: "native", message: "Native rule", test: { kind: "literal", value: { value: true } } },
        action.checks![0],
    ]);
    const validationsOrdering = [
        { type: "rid", rid: "native" },
        { type: "rid", rid: "managed" },
    ];
    expect(compileFoundrySubmissionCriteria(pulled, meta.actionType)).toEqual({
        validationsOrdering,
        validationsToCreate: {},
        validationsToUpdate: {},
        validationsToDelete: [],
    });
    const checks = pulled.checks!.map((check) => ({ ...check, message: "Updated " + check.code }));
    expect(compileFoundrySubmissionCriteria({ ...pulled, checks }, meta.actionType)).toEqual({
        validationsOrdering,
        validationsToCreate: {},
        validationsToDelete: [],
        validationsToUpdate: {
            native: {
                condition: { type: "true", true: {} },
                displayMetadata: {
                    typeClasses: [{ kind: "team", name: "Notes" }],
                    failureMessage: "Updated native",
                },
            },
            managed: {
                ...criterion,
                displayMetadata: { ...criterion.displayMetadata, failureMessage: "Updated Draft" },
            },
        },
    });
    expect(compileFoundrySubmissionCriteria({ ...pulled, checks: [] }, meta.actionType)).toEqual({
        validationsOrdering: [{ type: "rid", rid: "native" }],
        validationsToCreate: {},
        validationsToUpdate: {},
        validationsToDelete: ["managed"],
    });
});

test("opting in cannot disclose restricted submission rules or messages", () => {
    const meta = supplemental();
    const group = meta.actionType.actionTypeLogic.validation.actionTypeLevelValidation;
    group.readAuthorization = { type: "markingIds", markingIds: ["reviewers"] };
    expect(convertFoundryMetaActionType(publicAction, meta, true).checks).toBeUndefined();
    expect(() => compileFoundrySubmissionCriteria(action, meta.actionType)).toThrow("authorization");
});

test("preserves function bindings while adapting read-only interface property IDs to the write model", async () => {
    const row = loaded();
    const details = {
        functionRid: "ri.functions.main.function.save",
        functionVersion: "1.2.3",
        functionInputValues: {
            title: {
                type: "interfaceParameterPropertyValue",
                interfaceParameterPropertyValue: {
                    parameterId: "record",
                    sharedPropertyTypeRid: "title-rid",
                },
            },
            description: {
                type: "interfaceParameterPropertyValueV2",
                interfaceParameterPropertyValueV2: {
                    parameterId: "record",
                    interfacePropertyTypeRid: "description-rid",
                },
            },
        },
    };
    Object.assign(row.actionType.actionTypeLogic.logic, {
        rules: [{ type: "functionRule", functionRule: details }],
    });
    const { client, calls } = fixture([row]);
    await updateFoundrySubmissionCriteria(client, { ...options, dryRun: true });
    expect(calls[1]!.body).toMatchObject({
        modificationRequest: {
            actionTypesToUpdate: {
                [actionTypeRid]: {
                    logic: {
                        rules: [
                            {
                                type: "functionRule",
                                functionRule: {
                                    ...details,
                                    functionInputValues: {
                                        title: {
                                            type: "interfaceParameterPropertyValue",
                                            interfaceParameterPropertyValue: {
                                                parameterId: "record",
                                                sharedPropertyTypeRidOrIdInRequest: {
                                                    type: "rid",
                                                    rid: "title-rid",
                                                },
                                            },
                                        },
                                        description: {
                                            type: "interfaceParameterPropertyValueV2",
                                            interfaceParameterPropertyValueV2: {
                                                parameterId: "record",
                                                interfacePropertyTypeRidOrIdInRequest: {
                                                    type: "rid",
                                                    rid: "description-rid",
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        ],
                    },
                },
            },
        },
    });
});

test("an approval is for the exact native edit, including omitted managed criteria", async () => {
    const initial = fixture([loaded()]);
    const empty = {
        ...options,
        dryRun: true,
        actions: [{ actionTypeRid, action: { ...action, checks: [] } }],
    };
    const preview = await updateFoundrySubmissionCriteria(initial.client, empty);
    const row = loaded();
    row.actionType = supplemental().actionType as unknown as typeof row.actionType;
    const { client, calls } = fixture([row]);
    await expect(
        updateFoundrySubmissionCriteria(client, { ...empty, dryRun: false, reviewedPatch: preview.patch })
    ).rejects.toThrow("changed since review");
    expect(calls.map((c) => c.url)).toEqual([loadUrl]);
    expect((await updateFoundrySubmissionCriteria(client, empty)).changes).toEqual([
        { actionTypeRid, create: [], update: [], remove: ["managed"] },
    ]);
});

test("message-only edits preserve native condition display order", () => {
    const meta = supplemental();
    const rule = meta.actionType.actionTypeLogic.validation.actionTypeLevelValidation.rules.native!;
    rule.condition = {
        type: "not",
        not: { condition: { type: "true", true: {} }, displayMetadata: { index: 7 } },
    };
    const pulled = convertFoundryMetaActionType(publicAction, meta, true);
    pulled.checks![0]!.message = "Edited";
    expect(
        compileFoundrySubmissionCriteria(pulled, meta.actionType).validationsToUpdate.native?.condition
    ).toEqual(rule.condition);
});

test("the CLI can review, reopen and apply exactly the same criteria release over Connect", async () => {
    const { client, calls } = fixture([loaded()]);
    access.mockReturnValue(
        Effect.succeed({
            egress: { fetch: (request: Request) => Effect.promise(() => client.fetch(request)) },
        })
    );
    const release = build(implementOntology(contract));
    const destination = () =>
        foundryTarget({
            baseUrl,
            ontologyRid,
            connection: {},
            deploy: {
                submissionCriteria: { createNote: actionTypeRid },
                expectedOntologyVersion,
                ontologyBranchRid,
            },
        });
    const run = <T>(effect: Effect.Effect<T, unknown, Platform | import("effect").Scope.Scope>) =>
        Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer))));
    const { review, plan } = await run(destination().review!(release));
    expect(plan).toMatchObject({ changes: [{ actionTypeRid, create: ["Draft"] }] });
    expect(calls.map((c) => c.url)).toEqual([loadUrl, dryRunUrl]);
    const applied = await run(destination().deploy!(release, review));
    expect(applied).toEqual({ id: release.id, changed: true });
    expect(calls.map((c) => c.url)).toEqual([loadUrl, dryRunUrl, loadUrl, dryRunUrl, applyUrl]);
});
