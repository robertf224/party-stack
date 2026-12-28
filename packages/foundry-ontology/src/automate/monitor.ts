import { objectRead } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import {
    analyzeSubscription,
    immutableDefinition,
    type SubscriptionDefinition,
    type ModuleRelease,
} from "@party-stack/ontology-spec";
import { planTemporalQuery, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { Effect, Equal } from "effect";
import { filteredObjectSet } from "../adapter/foundryObjectSearch.js";
import { structFields } from "../adapter/structFields.js";
import { arrayProperties, exactSubsetFilter, nullFreeProperties } from "../adapter/subsetFilter.js";
import type { ObjectSet } from "@osdk/foundry.ontologies";

type UnsupportedReason = "workflow" | "policy" | "clock" | "shape" | "filter" | "action" | "identity";
export type MonitorPlan = {
    readonly name: string;
    readonly release: string;
    readonly ontologyRid: string;
} & (
    | { readonly kind: "unsupported"; readonly reason: UnsupportedReason }
    | {
          /** A reviewable time condition, independent of the monitor wire format. */
          readonly kind: "time";
          readonly cron: string;
          readonly timeZone: "UTC";
          readonly actionTypeRid: string;
          readonly parametersByRid: Readonly<Record<string, StaticValue>>;
      }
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

export const rid = (id: string | undefined): id is string =>
    !!id && /^ri\.[\w-]+\.[\w-]*\.[\w-]+\.[\w.-]+$/.test(id);

// A cron field restarts at the enclosing boundary. */7 would run after
// four minutes at the top of each hour, not every seven minutes.
function intervalCron(ms: number): string | undefined {
    const minutes = ms / 60_000;
    if (!Number.isInteger(minutes)) return;
    if (minutes === 1) return "* * * * *";
    if (minutes < 60 && 60 % minutes === 0) return `*/${minutes} * * * *`;
    const hours = minutes / 60;
    if (!Number.isInteger(hours) || 24 % hours !== 0) return;
    if (hours === 24) return "0 0 * * *";
    return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
}

type StaticValue =
    | { readonly type: "string"; readonly string: string }
    | { readonly type: "boolean"; readonly boolean: boolean }
    | { readonly type: "integer"; readonly integer: number }
    | { readonly type: "double"; readonly double: number };

function staticValue(kind: string, value: unknown): StaticValue | undefined {
    if (kind === "string" && typeof value === "string") return { type: kind, string: value };
    if (kind === "boolean" && typeof value === "boolean") return { type: kind, boolean: value };
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    if (kind === "integer" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647)
        return { type: kind, integer: value };
    if (kind === "double") return { type: kind, double: value };
}

/** Compile an already validated createAutomation action. A wider object set
 * plus a residual predicate is unsound here. A row could enter the narrow
 * set without entering the wider one again. */
export const compileMonitor = Effect.fn("Foundry.compileMonitor")(function* (
    release: ModuleRelease,
    ontologyRid: string,
    { title: name, definition }: { readonly title: string; readonly definition: SubscriptionDefinition }
): Effect.fn.Return<MonitorPlan> {
    const { manifest } = release;
    const ir = manifest.ontology;
    const common = { name, release: release.id, ontologyRid };
    const unsupported = (reason: UnsupportedReason): MonitorPlan => ({
        ...common,
        kind: "unsupported",
        reason,
    });

    if (!name.trim()) return unsupported("shape");
    if (rid(ir.id) && ir.id !== ontologyRid) return unsupported("identity");
    if (ir.policy) return unsupported("policy");
    if (ir.context) {
        // Metadata pulls declare the current user. A saved set must still
        // be meaningful without a session. Reuse query validation to check
        // every use of context, including nested expressions.
        if (!ir.context.type) return unsupported("policy");
        const context = resolveType(ir, ir.context.type);
        if (
            context.kind !== "struct" ||
            context.value.fields.some(
                (field) => field.name !== "user" || resolveType(ir, field.type).kind !== "string"
            )
        )
            return unsupported("policy");
    }
    const rule = analyzeSubscription(ir, definition);
    const { action } = rule;
    if (manifest.implementation.actions?.[action.name]?.kind === "workflow") return unsupported("workflow");
    if (Object.hasOwn(manifest.implementation.actions ?? {}, action.name)) return unsupported("action");
    if (rule.kind === "onSchedule") {
        const cron = intervalCron(rule.intervalMs);
        if (!cron) return unsupported("clock");
        if (!rid(action.id)) return unsupported("identity");
        const parametersByRid: Record<string, StaticValue> = Object.create(null);
        for (const [name, value] of Object.entries(rule.parameters)) {
            const parameter = action.parameters.find((p) => p.name === name);
            if (
                !parameter ||
                !rid(parameter.id) ||
                action.id === parameter.id ||
                Object.hasOwn(parametersByRid, parameter.id)
            )
                return unsupported("identity");
            const encoded = staticValue(resolveType(ir, parameter.type).kind, value);
            if (!encoded) return unsupported("action");
            parametersByRid[parameter.id] = encoded;
        }
        return immutableDefinition({
            ...common,
            kind: "time" as const,
            cron,
            timeZone: "UTC" as const,
            actionTypeRid: action.id,
            parametersByRid,
        });
    }
    if (planTemporalQuery(rule.query)) return unsupported("clock");
    if (ir.context && validateQueryDocument({ ...ir, context: undefined }, rule.query).length)
        return unsupported("policy");
    const { root } = rule;
    const read = objectRead(rule.query);
    if (!read || read.subset.page || root.query.select.length !== 1) return unsupported("shape");
    const object = ir.objectTypes.find((o) => o.name === read.subset.from.source.objectType);
    if (!object || read.select?.[0] !== object.primaryKey) return unsupported("shape");
    const parameter = action.parameters[0];
    if (!parameter || action.parameters.length !== 1 || rule.key !== parameter.name)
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
});

export interface MonitorDestination {
    readonly parentRid: string;
    readonly userId: string;
    /** Read back from the provider, before using a versioned object set. */
    readonly saved?: {
        readonly ontologyRid: string;
        readonly versionedObjectSetRid: string;
        readonly objectSet: ObjectSet;
    };
}

/** Make a disabled, unpublished draft. Never use a temporary set, an
 * inferred parameter RID, or an account chosen by the action input. */
export function draftFoundryMonitor(
    plan: Exclude<MonitorPlan, { kind: "unsupported" }>,
    { saved, parentRid, userId }: MonitorDestination
) {
    if (!rid(parentRid) || !userId.trim()) throw new TypeError("Expected a destination and subscriber.");
    const { action, logic } = condition(plan, saved);
    // Foundry uses the same UUID as the subscriber's effect key and in the execution order.
    const effectId = crypto.randomUUID();
    return {
        parentRid,
        name: plan.name,
        markings: [] as string[],
        publishOnCreate: false,
        shouldExecuteAfterCreate: false,
        logic,
        metadata: {
            disabled: {
                isDisabledIndefinitely: true,
                reason: {
                    type: "userProvided" as const,
                    userProvided: { reason: "Created as a disabled, unpublished draft." },
                },
            },
            expiry: {},
            globalEffectExecutionSettings: {
                batchSize: 1,
                effectOrdering: { type: "defaultEffectOrdering" as const, defaultEffectOrdering: [effectId] },
            },
            muted: { forUsers: [] as string[] },
            renderingV2: {},
            subscribers: [
                {
                    subscriberType: { type: "user", user: { userId } },
                    recoveryEffects: {},
                    triggerEffects: { [effectId]: { type: "action", action } },
                } as const,
            ],
        },
    };
}

function condition(plan: Exclude<MonitorPlan, { kind: "unsupported" }>, saved: MonitorDestination["saved"]) {
    if (plan.kind === "time") {
        const actionInputs = Object.fromEntries(
            Object.entries(plan.parametersByRid).map(([rid, staticValue]) => [
                rid,
                { type: "staticValue", staticValue } as const,
            ])
        );
        return {
            action: { actionTypeRid: plan.actionTypeRid, actionInputs },
            logic: {
                type: "schedule",
                schedule: {
                    cronExpression: plan.cron,
                    timeZone: plan.timeZone,
                    displayMetadata: { useCronStringConfig: true },
                    setStartTimeOnSave: false,
                },
            },
        } as const;
    }
    if (
        !saved ||
        !rid(saved.versionedObjectSetRid) ||
        saved.ontologyRid !== plan.ontologyRid ||
        !Equal.equals(saved.objectSet, plan.objectSet)
    )
        throw new TypeError("Expected the exact saved object set for this ontology.");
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
        action,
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
    };
}
