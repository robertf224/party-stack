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
import type { Expression } from "@party-stack/ontology-spec";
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
