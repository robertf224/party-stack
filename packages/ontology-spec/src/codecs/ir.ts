import { Schema } from "effect";
import definition from "../ir/schema.js";
import { analyzeSubscription } from "../subscriptions.js";
import { compileEffectSchemas, compileEffectStruct } from "./compiler.js";
import type { AtomicProgram, OntologyIR, QueryDocument, Expression, TypeDef } from "../ir/generated/types.js";
import type { SubscriptionDefinition } from "../subscriptions.js";

// These boundary schemas are derived from the same self-describing definitions
// that generate the portable TypeScript interfaces.
const schemas = compileEffectSchemas(definition).namedSchemas;
export const OntologyIRSchema = Schema.toEncoded(schemas.OntologyIR!) as Schema.Codec<OntologyIR>;
export const QueryDocumentSchema = Schema.toEncoded(schemas.QueryDocument!) as Schema.Codec<QueryDocument>;
export const AtomicProgramSchema = Schema.toEncoded(schemas.AtomicProgram!) as Schema.Codec<AtomicProgram>;
export const ExpressionSchema = Schema.toEncoded(schemas.Expression!) as Schema.Codec<Expression>;
export const TypeDefSchema = Schema.toEncoded(schemas.TypeDef!) as Schema.Codec<TypeDef>;

const rowTrigger = {
    query: QueryDocumentSchema,
    key: Schema.optional(Schema.NonEmptyString),
    actionType: Schema.NonEmptyString,
    concurrency: Schema.optional(Schema.Int),
};
const single = {
    kind: Schema.Literal("once"),
    onResult: Schema.optional(
        Schema.Struct({
            actionType: Schema.NonEmptyString,
            parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        })
    ),
    actionType: Schema.NonEmptyString,
    parameters: Schema.Record(Schema.String, Schema.Unknown),
};
export const SubscriptionDefinitionSchema = Schema.Union([
    Schema.Struct({ ...single, at: Schema.NonEmptyString }),
    Schema.Struct({ ...single, query: QueryDocumentSchema, timeoutMs: Schema.optional(Schema.Int) }),
    Schema.Struct({
        kind: Schema.Literal("onEnter"),
        ...rowTrigger,
        includeExisting: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({ kind: Schema.Literal("onChange"), ...rowTrigger }),
    Schema.Struct({ kind: Schema.Literal("onExit"), ...rowTrigger }),
    Schema.Struct({
        kind: Schema.Literal("onSchedule"),
        intervalMs: Schema.Int,
        actionType: Schema.NonEmptyString,
        parameters: Schema.Record(Schema.String, Schema.Unknown),
    }),
]) satisfies Schema.Codec<SubscriptionDefinition>;

/** Both release packaging and authenticated creation check the same contract.
 * Never accept an actor, code or credentials as extra configuration. */
export function validateSubscription(ir: OntologyIR, definition: SubscriptionDefinition) {
    const plan = analyzeSubscription(ir, definition);
    if (plan.kind === "onSchedule" || plan.kind === "once") {
        const schema = compileEffectStruct(
            ir,
            plan.action.parameters.map((p) =>
                p.defaultValue ? { ...p, type: { kind: "optional" as const, value: { type: p.type } } } : p
            )
        );
        Schema.decodeUnknownSync(Schema.toEncoded(schema), { onExcessProperty: "error" })(plan.parameters);
    }
    if (plan.kind === "once" && plan.onResult) {
        const reply = plan.onResult;
        const target = ir.actionTypes.find((a) => a.name === reply.actionType)!;
        const bound = ir.policy?.actions?.find((policy) => policy.actionType === target.name)?.bind;
        const args = target.parameters
            .filter((f) => f.name !== "result" && !bound?.some((b) => b.parameter === f.name))
            .map((p) =>
                p.defaultValue ? { ...p, type: { kind: "optional" as const, value: { type: p.type } } } : p
            );
        Schema.decodeUnknownSync(Schema.toEncoded(compileEffectStruct(ir, args)), {
            onExcessProperty: "error",
        })(reply.parameters ?? {});
    }
    return plan;
}
