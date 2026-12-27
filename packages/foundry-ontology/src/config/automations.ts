import { isDeepStrictEqual } from "node:util";
import { objectRead } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { analyzeAutomation, immutableDefinition, type ModuleRelease } from "@party-stack/ontology-spec";
import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { Effect } from "effect";
import { filteredObjectSet } from "../adapter/foundryObjectSearch.js";
import { structFields } from "../adapter/structFields.js";
import { arrayProperties, exactSubsetFilter, nullFreeProperties } from "../adapter/subsetFilter.js";
import type { ObjectSet } from "@osdk/foundry.ontologies";

type UnsupportedReason =
    | "catalog"
    | "workflow"
    | "policy"
    | "clock"
    | "shape"
    | "filter"
    | "action"
    | "identity";
export type FoundryAutomationPlan = {
    readonly name: string;
    readonly release: string;
    readonly ontologyRid: string;
} & (
    | { readonly kind: "unsupported"; readonly reason: UnsupportedReason }
    | {
          /** Candidate only. Publication also needs an approved identity, durable
           * object set and agreement to Foundry's evaluation and retry semantics. */
          readonly kind: "objectsAdded";
          readonly objectSet: ObjectSet;
          readonly objectTypeRid: string;
          readonly actionTypeRid: string;
          readonly parameterRid: string;
          readonly concurrency: number;
      }
);

const rid = (id: string | undefined): id is string =>
    !!id && /^ri\.[\w-]+\.[\w-]*\.[\w-]+\.[\w.-]+$/.test(id);

/** Pure preflight over a release authored against pulled Foundry metadata.
 * Translating a broader filter and checking the rest inside the action is
 * unsound. An object can enter the narrow set without re-entering the broad one. */
export const planFoundryAutomations = Effect.fn("Foundry.planAutomations")(function* (
    release: ModuleRelease,
    ontologyRid: string
) {
    const { manifest } = release;
    const ir = manifest.ontology;
    return yield* Effect.forEach(Object.entries(manifest.automations ?? {}), ([name, rule]) =>
        Effect.gen(function* (): Effect.fn.Return<FoundryAutomationPlan> {
            const common = { name, release: release.id, ontologyRid };
            const unsupported = (reason: UnsupportedReason): FoundryAutomationPlan => ({
                ...common,
                kind: "unsupported",
                reason,
            });
            if (rule.kind === "catalog") return unsupported("catalog");
            if (ir.context || ir.policy) return unsupported("policy");
            if (planTemporalQuery(rule.query)) return unsupported("clock");
            const { action, root } = analyzeAutomation(ir, rule);
            if (manifest.implementation.actions?.[action.name]?.kind === "workflow")
                return unsupported("workflow");
            const read = objectRead(rule.query);
            if (!read || read.subset.page || root.query.select.length !== 1) return unsupported("shape");
            const object = ir.objectTypes.find((o) => o.name === read.subset.from.source.objectType);
            if (!object || read.select?.[0] !== object.primaryKey) return unsupported("shape");
            const parameter = action.parameters[0];
            if (
                !parameter ||
                action.parameters.length !== 1 ||
                rule.key !== parameter.name ||
                Object.hasOwn(manifest.implementation.actions ?? {}, action.name)
            )
                return unsupported("action");
            const type = resolveType(ir, parameter.type);
            if (type.kind !== "objectReference" || type.value.objectType !== object.name)
                return unsupported("action");
            if (
                !rid(object.id) ||
                !rid(action.id) ||
                !rid(parameter.id) ||
                new Set([object.id, action.id, parameter.id]).size !== 3
            )
                return unsupported("identity");
            const result = yield* Effect.result(compileObjectSubset(ir, read.subset));
            if (result._tag === "Failure") return unsupported("filter");
            const exact = exactSubsetFilter(
                result.success.query?.where,
                arrayProperties(ir, object),
                nullFreeProperties(ir, object),
                structFields(ir, object)
            );
            if (!exact) return unsupported("filter");
            return immutableDefinition({
                ...common,
                kind: "objectsAdded" as const,
                objectSet: filteredObjectSet(object.name, exact.query),
                objectTypeRid: object.id,
                actionTypeRid: action.id,
                parameterRid: parameter.id,
                concurrency: rule.concurrency ?? 1,
            });
        })
    );
});

/** Translate the supported subset to an unpublished, disabled monitor request.
 * Require a read-back of the saved version in this ontology. Never use a
 * temporary object set or mistake a parameter API name for a parameter RID. */
export function draftFoundryMonitor(
    plan: Extract<FoundryAutomationPlan, { kind: "objectsAdded" }>,
    target: {
        readonly parentRid: string;
        readonly userId: string;
        readonly saved: {
            readonly ontologyRid: string;
            readonly versionedObjectSetRid: string;
            readonly objectSet: ObjectSet;
        };
    }
) {
    const { saved, parentRid, userId } = target;
    if (
        !rid(saved.versionedObjectSetRid) ||
        !rid(parentRid) ||
        !userId.trim() ||
        saved.ontologyRid !== plan.ontologyRid ||
        !isDeepStrictEqual(saved.objectSet, plan.objectSet)
    )
        throw new TypeError("Expected the exact saved object set, destination and subscriber.");
    const action = {
        actionTypeRid: plan.actionTypeRid,
        executionMode: { type: "perObject", perObject: {} },
        // This is a per-object effect. A batch here still invokes the action
        // separately for each affected object. Review parallelism before publishing.
        executionSettings: { batchSize: plan.concurrency },
        actionInputs: {
            [plan.parameterRid]: {
                type: "affectedObject",
                affectedObject: { objectTypeRid: plan.objectTypeRid },
            },
        },
    } as const;
    return {
        parentRid,
        name: plan.name,
        markings: [] as string[],
        publishOnCreate: false,
        shouldExecuteAfterCreate: false,
        logic: {
            type: "event",
            event: {
                eventType: {
                    type: "objectSetEvent",
                    objectSetEvent: {
                        versionedObjectSetRid: saved.versionedObjectSetRid,
                        eventType: "OBJECT_ADDED",
                        eventTypeV2: { type: "added", added: {} },
                    },
                },
            },
        } as const,
        metadata: {
            disabled: { isDisabledIndefinitely: true },
            muted: { forUsers: [] as string[] },
            renderingV2: {},
            subscribers: [
                {
                    subscriberType: { type: "user", user: { userId } },
                    recoveryEffects: {},
                    triggerEffects: { invoke: { type: "action", action } },
                } as const,
            ],
        },
    };
}
