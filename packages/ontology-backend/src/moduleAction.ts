import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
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
const fields = Schema.Record(Schema.String, Schema.Unknown);
const key = Schema.Union([Schema.String, Schema.Number]);
const objectType = Schema.NonEmptyString;
const edits = Schema.Array(
    Schema.Union([
        Schema.Struct({ kind: Schema.Literal("create"), objectType, value: fields }),
        Schema.Struct({ kind: Schema.Literal("update"), objectType, key, changes: fields }),
        Schema.Struct({ kind: Schema.Literal("delete"), objectType, key }),
    ])
);
const decode = Schema.decodeUnknownEffect(Schema.Struct({ edits, result: Schema.optional(Schema.Unknown) }), {
    onExcessProperty: "error",
});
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
        const output = yield* executeModuleFunction(local, (body) => body(tx), parameters, run).pipe(
            Effect.provideService(CurrentInvocation, undefined),
            Effect.flatMap((value) =>
                Effect.try({ try: () => wire.decode(wire.encode(value)), catch: () => invalid() })
            ),
            Effect.flatMap((value) => decode(value).pipe(Effect.mapError(() => invalid())))
        );
        if (!action.returnType && output.result !== undefined) return yield* invalid();
        if (action.returnType && grants && !(yield* grants.canWrite(action.returnType, output.result)))
            return yield* invalid("Forbidden");
        for (const edit of output.edits) {
            const type = types.get(edit.objectType);
            if (!type) return yield* invalid();
            const previous = edit.kind === "create" ? undefined : yield* tx.get(type.name, edit.key);
            if (edit.kind !== "create" && !previous) return yield* invalid("NotFound");
            if (edit.kind === "delete") {
                yield* tx.delete(type.name, edit.key);
                continue;
            }
            const values = edit.kind === "create" ? edit.value : edit.changes;
            for (const [name, value] of Object.entries(values)) {
                const field = type.properties.find((p) => p.name === name);
                if (!field || (edit.kind === "update" && name === type.primaryKey)) return yield* invalid();
                if (
                    grants &&
                    !(yield* grants.canWrite(field.type, value, previous && Effect.succeed(previous[name])))
                )
                    return yield* invalid("Forbidden");
            }
            if (edit.kind === "create") {
                // A hidden row can be missing from tx.get. An insert must still
                // fail on collision instead of replacing that row.
                yield* tx.append(type.name, [edit.value]);
            } else
                yield* tx.patch(
                    type.name,
                    edit.key,
                    Object.entries(edit.changes).map(([name, value]) => ({ path: [name], value }))
                );
        }
        return output.result;
    });
}
