import { BackendError } from "@party-stack/ontology-backend";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { Effect } from "effect";
import { executeTransactionMutator, withTransactionCollections } from "../runtime/transactions.js";
import { createReadTx } from "./mutators/createReadTx.js";
import type { OntologyMutatorRegistry, OntologyFunctionRegistry } from "./mutators/types.js";
import type { OwnedBackendOptions } from "@party-stack/ontology-backend/owned";
export interface SdkHandlers {
    readonly ir: OwnedBackendOptions["ir"];
    readonly mutators?: OntologyMutatorRegistry;
    readonly functions?: OntologyFunctionRegistry;
}
const promise = <A>(body: () => Promise<A>) =>
    Effect.tryPromise({
        try: body,
        catch: (cause) =>
            cause instanceof BackendError
                ? cause
                : new BackendError({
                      operation: "executeFunction",
                      kind: "Internal",
                      message: "Function failed.",
                      retryable: false,
                      cause,
                  }),
    });
/** Translate SDK callbacks into owned transaction handlers. Declarative-only
 * actions keep the backend's default implementation. For a mixed action the
 * shared executor runs its declarative steps and SDK callback in one transaction. */
export function adaptSdkHandlers(
    options: SdkHandlers
): Required<Pick<OwnedBackendOptions, "mutators" | "functions">> {
    return {
        mutators: Object.fromEntries(
            options.ir.actionTypes
                .filter((action) => Object.hasOwn(options.mutators ?? {}, action.name))
                .map((action) => [
                    action.name,
                    (tx, invocation) =>
                        Effect.flatMap(CurrentExecutionContext, (context) =>
                            executeTransactionMutator({
                                ir: options.ir,
                                tx,
                                name: invocation.name,
                                parameters: invocation.parameters,
                                operationId: invocation.id,
                                replay: invocation.replay,
                                context,
                                mutators: options.mutators,
                            })
                        ),
                ])
        ),
        functions: Object.fromEntries(
            Object.entries(options.functions ?? {}).map(([name, handler]) => [
                name,
                (tx, parameters) =>
                    Effect.flatMap(CurrentExecutionContext, (context) =>
                        withTransactionCollections(options.ir, tx, (objects, ensureLoaded) =>
                            promise(async () =>
                                handler({
                                    tx: createReadTx(objects, ensureLoaded),
                                    args: parameters,
                                    context: context ?? {},
                                })
                            )
                        )
                    ),
            ])
        ),
    };
}
