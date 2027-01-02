import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { applyEdits, snapshotEdits } from "./actionEdits.js";
import { actionExpressions } from "./actions.js";
import { BackendError } from "./errors.js";
import { CurrentInvocation, executeModuleFunction } from "./invocation.js";
import { CurrentExecutionContext } from "./policy.js";
import type { ActionRequest } from "./index.js";
import type { OwnedWriteTransaction } from "./owned.js";
import type { ActionTypeDef, ReleaseManifest } from "@party-stack/ontology-spec";

// Even in-process implementations cross the same value boundary as a worker.
// Validate and persist one snapshot of nested fields, including handle lists.
const wire = Table.make<unknown>({ name: "actionType" });
const decode = Schema.decodeUnknownEffect(
    Schema.Struct({ edits: snapshotEdits, result: Schema.optional(Schema.Unknown) }),
    {
        onExcessProperty: "error",
    }
);
const invalid = (kind: "InvalidResponse" | "Forbidden" | "NotFound" = "InvalidResponse") =>
    new BackendError({
        operation: "applyAction",
        kind,
        retryable: false,
        actionOutcome: "not-committed",
        message:
            kind === "InvalidResponse" ? "Invalid module action edits." : "Action target is unavailable.",
    });

/** A private implementation replaces portable action logic on the owner only.
 * Run in the authorized transaction and apply the validated result on the host.
 * Never lend a transaction, child binding or egress grant to guest code. */
export function moduleAction(
    manifest: ReleaseManifest,
    action: ActionTypeDef,
    run: (parameters: Record<string, unknown>, api: unknown) => unknown
) {
    const { ontology: ir } = manifest;
    const local = { ...manifest, imports: undefined };
    const types = new Map(ir.objectTypes.map((t) => [t.name, t]));
    return Effect.fn("Module.action")(function* (tx: OwnedWriteTransaction, request: ActionRequest) {
        const context = yield* CurrentExecutionContext;
        const expressions = actionExpressions({ ir, tx, request, context });
        const parameters = yield* expressions.resolve;
        const grants = expressions.grants;
        grants?.read(action.parameters, parameters);
        const output = yield* executeModuleFunction(
            local,
            { snapshot: (body) => body(tx) },
            parameters,
            run,
            {
                parentObject: (yield* CurrentInvocation)?.parentObject ?? null,
            }
        ).pipe(
            Effect.provideService(CurrentInvocation, undefined),
            Effect.flatMap((value) =>
                Effect.try({ try: () => wire.decode(wire.encode(value)), catch: () => invalid() })
            ),
            Effect.flatMap((value) => decode(value).pipe(Effect.mapError(() => invalid())))
        );
        if (!action.returnType && output.result !== undefined) return yield* invalid();
        if (action.returnType && grants && !(yield* grants.canWrite(action.returnType, output.result)))
            return yield* invalid("Forbidden");
        yield* applyEdits({
            types,
            tx,
            invalid,
            edits: output.edits,
            verify: Effect.fnUntraced(function* (type, values, previous) {
                if (!grants) return;
                for (const field of type.properties) {
                    if (
                        Object.hasOwn(values, field.name) &&
                        !(yield* grants.canWrite(
                            field.type,
                            values[field.name],
                            previous && Effect.succeed(previous[field.name])
                        ))
                    )
                        return yield* invalid("Forbidden");
                }
            }),
        });
        return output.result;
    });
}
