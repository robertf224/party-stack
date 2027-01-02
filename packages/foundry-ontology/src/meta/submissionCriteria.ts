import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { fromFoundryCondition, portableParameters, toFoundryCondition } from "./submissionExpression.js";
import type { ActionType, ActionTypeUpdate, ValidationRule } from "@osdk/client.unstable";
import type { ActionTypeDef, Check } from "@party-stack/ontology-spec";

// Only this class grants the deployer ownership of a criterion. Native rules
// can be inspected when explicitly selected, but are never pruned on omission.
const marker = "party-stack.check";
type Patch = Pick<
    ActionTypeUpdate,
    "validationsOrdering" | "validationsToCreate" | "validationsToDelete" | "validationsToUpdate"
>;

function identify(loaded: ActionType) {
    const group = loaded.actionTypeLogic.validation.actionTypeLevelValidation;
    if (group?.readAuthorization?.type !== "none")
        throw new TypeError("Submission criteria require explicit unrestricted read authorization.");
    const { ordering, rules } = group;
    if (
        new Set(ordering).size !== ordering.length ||
        ordering.length !== Object.keys(rules).length ||
        ordering.some((id) => !id || !Object.hasOwn(rules, id))
    )
        throw new TypeError("Cannot reconcile incomplete Foundry validation ordering.");
    const codes = new Set<string>();
    return ordering.map((id) => {
        const rule = rules[id]!;
        const labels = rule.displayMetadata.typeClasses.filter((c) => c.kind === marker);
        const code = labels[0]?.name ?? id;
        if (!code.trim() || labels.length > 1 || codes.has(code))
            throw new TypeError("Ambiguous Foundry validation identity.");
        codes.add(code);
        return { id, rule, code, managed: labels.length === 1 };
    });
}

/** Only call for an action explicitly approved for projection into the pulled
 * definition. Each independent criterion must translate in its entirety. */
export function readFoundrySubmissionCriteria(action: ActionTypeDef, loaded: ActionType): Check[] {
    try {
        const rules = identify(loaded);
        const parameters = portableParameters(action, loaded);
        return rules.flatMap(({ code, rule }) => {
            try {
                const test = fromFoundryCondition(rule.condition, parameters);
                return [{ code, test, message: rule.displayMetadata.failureMessage }];
            } catch {
                // A partial translation of an OR could reject valid submissions.
                // The configured failure message is private in that case too.
                return [];
            }
        });
    } catch {
        // The public action remains readable if the supplemental data is
        // incomplete, inconsistent or permissioned.
        return [];
    }
}

export function desiredCriteria(checks: readonly Check[], parameters: ActionTypeDef["parameters"]) {
    const desired = new Map<string, ValidationRule>();
    for (const { code, message, test } of checks) {
        if (!code?.trim() || !message?.trim() || desired.has(code))
            throw new TypeError("Foundry submission checks require unique codes and public messages.");
        desired.set(code, {
            condition: toFoundryCondition(test, parameters),
            displayMetadata: {
                failureMessage: message,
                typeClasses: [{ kind: marker, name: code }],
            },
        });
    }
    return desired;
}

export function compileFoundrySubmissionCriteria(action: ActionTypeDef, loaded: ActionType): Patch {
    const rows = identify(loaded);
    if (loaded.actionTypeLogic.validation.actionTypeLevelValidation.writeAuthorization?.type !== "none")
        throw new TypeError("Cannot replace restricted Foundry validation rules.");
    if (!action.checks) throw new TypeError("Declare the desired submission checks before deploying.");
    const parameters = portableParameters(action, loaded);
    const desired = desiredCriteria(action.checks, parameters);
    const patch: Patch = {
        validationsToCreate: {},
        validationsToUpdate: {},
        validationsToDelete: [],
        validationsOrdering: [],
    };
    const retained = new Set<string>();
    for (const { code, id, managed, rule } of rows) {
        const replacement = desired.get(code);
        if (managed && !replacement) {
            // Fail closed if a newer provider added logic we cannot understand.
            fromFoundryCondition(rule.condition, parameters);
            patch.validationsToDelete.push(id);
            continue;
        }
        if (replacement) {
            // Imported native checks are addressed by their Foundry RID. Never
            // overwrite an unrepresentable policy by guessing its identity.
            const existing = toFoundryCondition(fromFoundryCondition(rule.condition, parameters), parameters);
            replacement.displayMetadata.typeClasses = rule.displayMetadata.typeClasses;
            const same = moduleFingerprint(existing) === moduleFingerprint(replacement.condition);
            // Keep native condition display ordering on message-only edits.
            if (same) replacement.condition = rule.condition;
            if (!same || replacement.displayMetadata.failureMessage !== rule.displayMetadata.failureMessage)
                Object.defineProperty(patch.validationsToUpdate, id, {
                    value: replacement,
                    enumerable: true,
                });
            retained.add(code);
        }
        patch.validationsOrdering.push({ type: "rid", rid: id });
    }
    for (const [code, rule] of desired) {
        if (retained.has(code)) continue;
        const key = "check" + patch.validationsOrdering.length;
        patch.validationsToCreate[key] = rule;
        patch.validationsOrdering.push({ type: "validationRuleIdInRequest", validationRuleIdInRequest: key });
    }
    return patch;
}
