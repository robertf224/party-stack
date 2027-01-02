import { bulkLoadOntologyEntities } from "@osdk/client.unstable";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { z } from "zod";
import { compileFoundrySubmissionCriteria } from "../meta/submissionCriteria.js";
import { toOntologyActionTypeName } from "../utils/actionTypeName.js";
import { ontologyMetadataContext } from "../utils/ontologyMetadataContext.js";
import type { planCriteria } from "./criteria.js";
import type {
    ActionType,
    ActionTypeUpdate,
    FunctionRule,
    FunctionRuleModification,
    LogicRule,
    LogicRuleModification,
    LogicRuleValue,
    LogicRuleValueModification,
} from "@osdk/client.unstable";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ActionTypeDef } from "@party-stack/ontology-spec";

type CriteriaUpdate = ReturnType<typeof planCriteria> & {
    readonly dryRun: boolean;
    readonly reviewedPatch?: string;
};

const unsupported = (): never => {
    throw new TypeError("Cannot preserve all native Foundry action settings during a criteria update.");
};

function ruleValues(values: Record<string, LogicRuleValue>): Record<string, LogicRuleValueModification> {
    return Object.fromEntries(
        Object.entries(values).map(([key, value]): [string, LogicRuleValueModification] => {
            if (value.type === "interfaceParameterPropertyValue") {
                const { parameterId, sharedPropertyTypeRid } = value.interfaceParameterPropertyValue;
                return [
                    key,
                    {
                        type: value.type,
                        interfaceParameterPropertyValue: {
                            parameterId,
                            sharedPropertyTypeRidOrIdInRequest: { type: "rid", rid: sharedPropertyTypeRid },
                        },
                    },
                ];
            }
            if (value.type === "interfaceParameterPropertyValueV2") {
                const { parameterId, interfacePropertyTypeRid } = value.interfaceParameterPropertyValueV2;
                return [
                    key,
                    {
                        type: value.type,
                        interfaceParameterPropertyValueV2: {
                            parameterId,
                            interfacePropertyTypeRidOrIdInRequest: {
                                type: "rid",
                                rid: interfacePropertyTypeRid,
                            },
                        },
                    },
                ];
            }
            return [key, value];
        })
    );
}

function preserveFunction(rule: FunctionRule): FunctionRuleModification {
    return { ...rule, functionInputValues: ruleValues(rule.functionInputValues) };
}

// The read and modification encodings are different. Struct fields in the
// read model are keyed by RID, but writes require API names.
function propertyEdits(rule: { propertyValues: Record<string, LogicRuleValue>; structFieldValues: object }) {
    if (Object.keys(rule.structFieldValues).length) unsupported();
    return {
        propertyValues: ruleValues(rule.propertyValues),
        structFieldValues: {},
        structFieldValuesV2: {},
    };
}

function preserveRule(rule: LogicRule): LogicRuleModification {
    switch (rule.type) {
        case "addObjectRule": {
            const { objectTypeId, logicRuleRid } = rule.addObjectRule;
            return {
                type: rule.type,
                addObjectRule: {
                    objectTypeId,
                    logicRuleIdentifier: logicRuleRid ? { type: "rid", rid: logicRuleRid } : undefined,
                    ...propertyEdits(rule.addObjectRule),
                },
            };
        }
        case "modifyObjectRule":
            return {
                type: rule.type,
                modifyObjectRule: {
                    objectToModify: rule.modifyObjectRule.objectToModify,
                    ...propertyEdits(rule.modifyObjectRule),
                },
            };
        case "addOrModifyObjectRule":
            return {
                type: rule.type,
                addOrModifyObjectRule: {
                    objectTypeId: rule.addOrModifyObjectRule.objectTypeId,
                    ...propertyEdits(rule.addOrModifyObjectRule),
                },
            };
        case "addOrModifyObjectRuleV2":
            return {
                type: rule.type,
                addOrModifyObjectRuleV2: {
                    objectToModify: rule.addOrModifyObjectRuleV2.objectToModify,
                    ...propertyEdits(rule.addOrModifyObjectRuleV2),
                },
            };
        case "functionRule":
            return { type: rule.type, functionRule: preserveFunction(rule.functionRule) };
        case "batchedFunctionRule":
            return {
                type: rule.type,
                batchedFunctionRule: {
                    ...rule.batchedFunctionRule,
                    functionDetails: preserveFunction(rule.batchedFunctionRule.functionDetails),
                },
            };
        case "scenarioRule":
        case "deleteObjectRule":
        case "addLinkRule":
        case "deleteLinkRule":
            return rule;
        default:
            return unsupported();
    }
}

function hasRedactions(value: unknown): boolean {
    return (
        typeof value === "object" &&
        value !== null &&
        (("type" in value && value.type === "redacted") || Object.values(value).some(hasRedactions))
    );
}

function update(action: ActionTypeDef, loaded: ActionType): ActionTypeUpdate | undefined {
    if (hasRedactions(loaded)) throw new TypeError("Cannot update a redacted Foundry action.");
    const patch = compileFoundrySubmissionCriteria(action, loaded);
    const {
        metadata,
        actionTypeLogic: { logic, validation, effects, webhooks, notifications, revert },
    } = loaded;
    const { ordering, readAuthorization, writeAuthorization } = validation.actionTypeLevelValidation;
    if (
        !Object.keys(patch.validationsToCreate).length &&
        !Object.keys(patch.validationsToUpdate).length &&
        !patch.validationsToDelete.length &&
        ordering.length === patch.validationsOrdering.length &&
        patch.validationsOrdering.every((key, i) => key.type === "rid" && key.rid === ordering[i])
    )
        return;
    // OMS replaces the action envelope, even when only validations change.
    // Reject shapes we can't round trip rather than submit lossy defaults.
    if (
        !metadata.entities ||
        !metadata.displayMetadata ||
        !metadata.parameterOrdering ||
        readAuthorization?.type !== "none" ||
        writeAuthorization?.type !== "none" ||
        notifications.length ||
        logic.actionLogRule ||
        effects?.synchronousPreWritebackEffect ||
        webhooks?.synchronousPreWritebackWebhook ||
        webhooks?.asynchronousPostWritebackWebhooks.length
    )
        return unsupported();
    return {
        apiName: metadata.apiName,
        displayMetadata: metadata.displayMetadata,
        actionApplyClientSettings: metadata.actionApplyClientSettings,
        actionLogConfiguration: metadata.actionLogConfiguration,
        formContentOrdering: metadata.formContentOrdering,
        branchSettings: metadata.branchSettings,
        isolationSettings: metadata.isolationSettings,
        notificationSettings: metadata.notificationSettings,
        owningResource: metadata.owningResource,
        provenance: metadata.provenance,
        returnConfiguration: metadata.returnConfiguration,
        scenarioSettings: metadata.scenarioSettings,
        status: metadata.status,
        submissionConfiguration: metadata.submissionConfiguration,
        typeGroups: metadata.entities.typeGroups.map((rid) => ({ type: "rid", rid })),
        parameterOrdering: metadata.parameterOrdering,
        parametersToCreate: {},
        parametersToDelete: [],
        parametersToUpdate: {},
        sectionsToCreate: {},
        sectionsToDelete: [],
        sectionsToUpdate: {},
        logic: { rules: logic.rules.map(preserveRule) },
        effects: effects ? {} : undefined,
        webhooks: webhooks ? { asynchronousPostWritebackWebhooks: [] } : undefined,
        notifications: [],
        revert,
        actionEditsValidation: validation.actionEditsValidation
            ? { type: "value", value: validation.actionEditsValidation }
            : undefined,
        readAuthorization,
        writeAuthorization,
        ...patch,
    };
}

// The public client exports ActionTypeUpdate but omits the OMS v2 modify
// service. Its request includes explicit empty collections for other edits.
function modification(
    ontologyBranchRid: string,
    expectedOntologyVersion: string,
    actionTypesToUpdate: Record<string, ActionTypeUpdate>
) {
    return {
        ontologyBranchRid,
        expectedOntologyVersion,
        shouldDeploy: false,
        actionTypesToUpdate,
        actionTypesToCreate: {},
        actionTypesToDelete: [],
        interfaceTypeSchemaMigrations: {},
        interfaceTypesToCreate: {},
        interfaceTypesToCreateInPackage: {},
        interfaceTypesToCreateInProject: {},
        interfaceTypesToCreateInProjectMarkings: {},
        interfaceTypesToDelete: [],
        interfaceTypesToUpdate: {},
        linkTypeEntityMetadata: {},
        linkTypes: {},
        manyToManyLinkTypeDatasources: {},
        objectTypeDatasources: {},
        objectTypeEntityMetadata: {},
        objectTypes: {},
        objectTypeSchemaMigrationInitializations: {},
        objectTypeSchemaMigrations: {},
        objectTypesToResetSchemaMigrationsAndDropEdits: {},
        ruleSetsToCreate: {},
        ruleSetsToDelete: [],
        ruleSetsToUpdate: {},
        sharedPropertyTypesToCreate: {},
        sharedPropertyTypesToCreateInPackage: {},
        sharedPropertyTypesToCreateInProject: {},
        sharedPropertyTypesToCreateInProjectMarkings: {},
        sharedPropertyTypesToDelete: [],
        sharedPropertyTypesToUpdate: {},
        typeGroupsToCreate: {},
        typeGroupsToDelete: [],
        typeGroupsToUpdate: {},
        workflowsToCreate: {},
        workflowsToDelete: [],
        workflowsToUpdate: {},
    };
}

async function modify(
    client: OntologyClient,
    modificationRequest: ReturnType<typeof modification>,
    dryRun: boolean
): Promise<unknown> {
    const url = new URL(
        "/ontology-metadata/api/ontology/v2/modify" + (dryRun ? "/dry-run" : ""),
        client.baseUrl
    );
    url.searchParams.set("ontologyRid", client.ontologyRid);
    const body = JSON.stringify(dryRun ? { modificationRequest } : modificationRequest);
    // The authenticated fetch wrapper can throw before returning a response.
    // Provider diagnostics may echo constants from native predicates.
    try {
        const response = await client.fetch(url.href, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body,
        });
        if (response.ok) return await response.json();
    } catch {
        // Expose only the operation that failed, never the server's message.
    }
    throw new Error(
        dryRun
            ? "Foundry criteria review failed."
            : "Foundry criteria update was not confirmed. Review the branch before retrying."
    );
}

const review = z.object({ type: z.literal("success"), success: z.object({}) });
const receipt = z.object({
    ontologyVersion: z.string().min(1),
    updatedActionTypes: z.record(
        z.string(),
        z.object({ metadata: z.object({ rid: z.string(), apiName: z.string() }) })
    ),
});

/** Apply a single version-checked edit to a non-default branch. Never merge or
 * publish it. A failed or uncertain write must be reviewed again before retry. */
export async function updateFoundrySubmissionCriteria(client: OntologyClient, options: CriteriaUpdate) {
    const { actions, ontologyBranchRid, expectedOntologyVersion, dryRun } = options;
    if (
        !ontologyBranchRid.trim() ||
        !expectedOntologyVersion.trim() ||
        !actions.length ||
        actions.some(({ actionTypeRid }) => !actionTypeRid.trim()) ||
        new Set(actions.map(({ actionTypeRid }) => actionTypeRid)).size !== actions.length ||
        new Set(actions.map(({ action }) => action.name)).size !== actions.length
    )
        throw new TypeError(
            "Foundry criteria require a branch, expected ontology version and unique action targets."
        );
    const { actionTypes } = await bulkLoadOntologyEntities(ontologyMetadataContext(client), undefined, {
        actionTypes: actions.map(({ actionTypeRid: rid }) => ({
            rid,
            versionReference: { type: "ontologyBranch", ontologyBranch: ontologyBranchRid },
        })),
        datasourceTypes: [],
        interfaceTypes: [],
        linkTypes: [],
        objectTypes: [],
        sharedPropertyTypes: [],
        typeGroups: [],
        loadRedacted: false,
        fallBackToOwningBranch: false,
        includeEntityMetadata: true,
    });
    const updates = new Map<string, ActionTypeUpdate>();
    if (actionTypes.length !== actions.length) throw new Error("Incomplete Foundry action load.");
    for (const [index, { actionTypeRid, action }] of actions.entries()) {
        const row = actionTypes[index];
        if (
            !row ||
            row.ontologyRid !== client.ontologyRid ||
            row.resolvedBranch?.type !== "nonDefault" ||
            row.resolvedBranch.nonDefault.rid !== ontologyBranchRid ||
            row.actionType.metadata.rid !== actionTypeRid ||
            toOntologyActionTypeName(row.actionType.metadata.apiName) !== action.name
        )
            throw new Error("Foundry action does not match the requested ontology, branch and target.");
        if (row.ontologyVersion !== expectedOntologyVersion)
            throw new Error("Foundry ontology version has changed. Review the submission criteria again.");
        const edit = update(action, row.actionType);
        if (edit) updates.set(actionTypeRid, edit);
    }
    const proposal = modification(ontologyBranchRid, expectedOntologyVersion, Object.fromEntries(updates));
    // Review identities and the exact replacement payload. Native rule text,
    // function bindings and other OMS settings stay out of the review output.
    const patch = moduleFingerprint(proposal);
    const changes = [...updates].map(([actionTypeRid, edit]) => ({
        actionTypeRid,
        create: Object.values(edit.validationsToCreate).map(
            (rule) => rule.displayMetadata.typeClasses[0]!.name
        ),
        update: Object.keys(edit.validationsToUpdate),
        remove: edit.validationsToDelete,
    }));
    if (options.reviewedPatch !== undefined && options.reviewedPatch !== patch)
        throw new Error("The submission criteria update changed since review.");
    if (!updates.size) return { ontologyVersion: expectedOntologyVersion, changed: false, changes, patch };
    if (!review.safeParse(await modify(client, proposal, true)).success)
        throw new Error("Foundry rejected the submission criteria dry run.");
    if (dryRun !== false) return { ontologyVersion: expectedOntologyVersion, changed: true, changes, patch };
    const result = receipt.safeParse(await modify(client, proposal, false));
    if (
        !result.success ||
        [...updates].some(([rid, edit]) => {
            const action = result.data.updatedActionTypes[rid];
            return action?.metadata.rid !== rid || action.metadata.apiName !== edit.apiName;
        })
    )
        throw new Error(
            "Foundry did not confirm the submission criteria update. Review the branch before retrying."
        );
    return { ontologyVersion: result.data.ontologyVersion, changed: true, changes, patch };
}
