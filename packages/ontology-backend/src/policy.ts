import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Context, Effect } from "effect";
import { denied, evaluatePolicyView } from "./policy/view.js";
import { queryExecutor } from "./query.js";
import { BackendError } from "./index.js";
import type { ActionRequest } from "./index.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { PolicyViewOptions } from "./policy/view.js";
import type { QueryReader } from "./query.js";
import type { Expression, OntologyIR, QuerySelection } from "@party-stack/ontology-spec";
import type { Uncertain } from "@party-stack/ontology-spec/utils";
import type { Schema } from "effect";

const claims = Table.make<unknown>({ name: "receipt-claims" });
/** Keep idempotency stable for an account even if its roles change. For a
 * non-account principal (for example an approval link), scope to all claims. */
export function receiptScope(context: Record<string, unknown>) {
    const account = replicaOwner(context);
    return account !== "anonymous" || !Object.keys(context).length
        ? account
        : "account:claims:" + receiptAccess(context);
}
export const receiptAccess = (context: Record<string, unknown>) =>
    digestBytesSync(new TextEncoder().encode(claims.encode(context)));

export interface ActionAuthorization {
    readonly projection?: import("./ivm/authorized.js").Projection;
    /** Stable authenticated partition, not a caller-supplied idempotency namespace. */
    readonly scope: string;
    /** Only return a cached result payload under the original claims. */
    readonly access?: string;
    /** Public input contracts exclude server-bound parameters. */
    readonly parameterSchemas: Readonly<Record<string, Schema.Codec<Record<string, unknown>>>>;
    readonly apply: (
        tx: OwnedReadTransaction,
        action: ActionRequest
    ) => Effect.Effect<
        {
            readonly parameters: Record<string, unknown>;
            readonly read: OwnedReadTransaction;
        },
        BackendError
    >;
}
/** Set at an authenticated boundary. Private even when the public ontology
 * has no user field. Absence means anonymous, never the installation owner. */
export const CurrentUser = Context.Reference<UserId | undefined>(
    "@party-stack/ontology-backend/CurrentUser",
    { defaultValue: () => undefined }
);

/** Trusted participants may add a transaction-local condition to one
 * operation. This never travels in an ActionRequest or across RPC. */
export const CurrentActionCondition = Context.Reference<
    | {
          readonly storage: import("./owned.js").OwnedStorageService;
          readonly operationId: string;
          /** Time fence repeated after authorization at an external provider handoff. */
          readonly beforeRedelivery?: Effect.Effect<void, BackendError>;
          readonly check: Effect.Effect<void, BackendError>;
      }
    | undefined
>("@party-stack/ontology-backend/CurrentActionCondition", { defaultValue: () => undefined });

/** Trusted invocation context for native application implementations. */
export const CurrentExecutionContext = Context.Reference<Record<string, unknown> | undefined>(
    "@party-stack/ontology-backend/CurrentExecutionContext",
    { defaultValue: () => undefined }
);
/** Trusted server composition only; never accepted through RPC data. */
export const CurrentActionAuthorization = Context.Reference<ActionAuthorization | undefined>(
    "@party-stack/ontology-backend/CurrentActionAuthorization",
    { defaultValue: () => undefined }
);
export const CurrentQueryAuthorization = Context.Reference<
    | {
          /** Verify the rule and produce the function's reader in the same snapshot. */
          readonly read: (
              tx: OwnedReadTransaction,
              name: string,
              parameters: Record<string, unknown>
          ) => Effect.Effect<OwnedReadTransaction, BackendError>;
          /** A new external operation must still be allowed to use this function's capabilities. */
          readonly check: Effect.Effect<void, BackendError>;
      }
    | undefined
>("@party-stack/ontology-backend/CurrentQueryAuthorization", { defaultValue: () => undefined });
export { policyProperties } from "./policy/view.js";
export { policyDependencies } from "./policy/planner.js";
export { policyIndexes } from "./policy/indexes.js";
export { actionReferenceIssues } from "./references.js";
export type { PolicyViewOptions } from "./policy/view.js";

/** One production path; the eager evaluator is retained privately for oracle tests. */
export function policyView(
    reader: QueryReader,
    context: Record<string, unknown>,
    options?: PolicyViewOptions
) {
    return Effect.try({
        try: () => evaluatePolicyView(reader, context, options),
        catch: (cause) =>
            cause instanceof BackendError
                ? cause
                : new BackendError({
                      operation: "policy",
                      kind: "InvalidConfiguration",
                      retryable: false,
                      message: "Invalid ontology policy.",
                      cause,
                  }),
    });
}

function parameterDependencies(expression: Expression): Set<string> {
    if (expression.kind === "literal") return new Set();
    const result = new Set<string>();
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        if ("kind" in value && value.kind === "literal") return;
        if ("kind" in value && value.kind === "inputReference" && "value" in value) {
            result.add((value.value as { name: string }).name);
            return;
        }
        Object.values(value).forEach((v) => (Array.isArray(v) ? v.forEach(visit) : visit(v)));
    };
    visit(expression);
    return result;
}
export const authorizeAction = Effect.fn("Policy.authorizeAction")(function* (
    reader: QueryReader,
    context: Record<string, unknown>,
    name: string,
    supplied: Record<string, unknown>,
    known?: ReadonlySet<string>
) {
    const rule = reader.ir.policy?.actions?.find((a) => a.actionType === name);
    const action = reader.ir.actionTypes.find((a) => a.name === name);
    if (!rule || !action) return yield* denied("applyAction");
    const parameters = { ...supplied },
        knownInputs = new Set(known ?? action.parameters.map((p) => p.name));
    const bindings = new Map(rule.bind?.map((b) => [b.parameter, b.expression]));
    const done = new Set<string>(),
        visiting = new Set<string>();
    const evaluator = queryExecutor({
        reader,
        context,
        inputs: parameters,
        inputDefinitions: action.parameters,
        knownInputs,
    });
    const bind = Effect.fnUntraced(function* (parameter: string): Effect.fn.Return<void, BackendError> {
        if (done.has(parameter)) return;
        if (visiting.has(parameter))
            return yield* new BackendError({
                operation: "policy.bind",
                kind: "InvalidConfiguration",
                message: "Cyclic action parameter bindings.",
                retryable: false,
            });
        visiting.add(parameter);
        const expr = bindings.get(parameter)!;
        for (const dependency of parameterDependencies(expr))
            if (bindings.has(dependency)) yield* bind(dependency);
        const value = yield* evaluator.evaluate(expr);
        if (value.certain) {
            parameters[parameter] = value.value;
            knownInputs.add(parameter);
        } else {
            delete parameters[parameter];
            knownInputs.delete(parameter);
        }
        visiting.delete(parameter);
        done.add(parameter);
    });
    for (const parameter of bindings.keys()) yield* bind(parameter);
    const check = yield* evaluator.evaluate(rule.check);
    if (check.certain && typeof check.value !== "boolean")
        return yield* new BackendError({
            operation: "policy.check",
            kind: "InvalidConfiguration",
            message: "Policy check must return a boolean.",
            retryable: false,
        });
    return {
        parameters,
        knownInputs,
        check: check as Uncertain<boolean>,
        read: (yield* policyView(reader, context, {
            additionalObjects: rule.additionalObjects,
            inputs: parameters,
            inputDefinitions: action.parameters,
        })).tx,
    };
});

/** Only immutable context/literal computations may specialize the public contract.
 * Database-dependent checks continue to run for each request/transaction.
 */
function contextOnly(value: unknown): boolean {
    if (!value || typeof value !== "object") return true;
    if ("kind" in value) {
        if (value.kind === "literal") return true;
        if (
            ["inputReference", "localReference", "exists", "lookup", "related", "now", "uuid"].includes(
                String(value.kind)
            )
        )
            return false;
    }
    return Object.values(value).every((v) => (Array.isArray(v) ? v.every(contextOnly) : contextOnly(v)));
}

export const specializePolicy = Effect.fnUntraced(function* (options: {
    reader: QueryReader;
    context: Record<string, unknown>;
    ir: OntologyIR;
}) {
    const { ir, context } = options;
    const evaluator = queryExecutor({ reader: options.reader, context, knownInputs: new Set() });
    const condition = Effect.fnUntraced(function* (expression: Expression) {
        if (!contextOnly(expression)) return undefined;
        const value = yield* evaluator.evaluate(expression);
        if (!value.certain) return undefined;
        if (typeof value.value !== "boolean")
            return yield* new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "A policy condition must return a boolean.",
                retryable: false,
            });
        return value.value;
    });
    const specialize = Effect.fnUntraced(function* (
        items: readonly QuerySelection[]
    ): Effect.fn.Return<QuerySelection[], BackendError> {
        const selected: QuerySelection[] = [];
        for (const item of items) {
            if (item.kind === "sub") {
                selected.push({
                    ...item,
                    value: {
                        ...item.value,
                        query: { ...item.value.query, select: yield* specialize(item.value.query.select) },
                    },
                });
            } else if (item.kind === "field") selected.push(item);
            else {
                const branches = [];
                let fallback = item.value.else ?? [];
                for (const branch of item.value.branches) {
                    const test = yield* condition(branch.condition);
                    if (test === false) continue;
                    if (test === true) {
                        fallback = branch.select;
                        break;
                    }
                    branches.push({ ...branch, select: yield* specialize(branch.select) });
                }
                const otherwise = yield* specialize(fallback);
                if (branches.length) selected.push({ ...item, value: { branches, else: otherwise } });
                else selected.push(...otherwise);
            }
        }
        return selected;
    });
    const policy = ir.policy!;
    const objects = { ...policy.objects, select: yield* specialize(policy.objects.select) };
    const additional = Effect.fnUntraced(function* (rule: {
        additionalObjects?: import("@party-stack/ontology-spec").QueryDocument;
    }) {
        if (!rule.additionalObjects) return {};
        const select = yield* specialize(rule.additionalObjects.select);
        return { additionalObjects: select.length ? { ...rule.additionalObjects, select } : undefined };
    });
    const actions = [];
    for (const rule of policy.actions ?? [])
        if ((yield* condition(rule.check)) !== false) actions.push({ ...rule, ...(yield* additional(rule)) });
    const queries = [];
    for (const rule of policy.functions ?? [])
        if ((yield* condition(rule.check)) !== false) queries.push({ ...rule, ...(yield* additional(rule)) });
    const specialized: OntologyIR = {
        ...ir,
        policy: { ...policy, objects, actions, functions: queries },
    };
    return { specialized, actions, queries };
});
