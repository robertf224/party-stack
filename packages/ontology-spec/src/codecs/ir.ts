import { Schema } from "effect";
import definition from "../ir/schema.js";
import { compileEffectSchemas } from "./compiler.js";
import type { AutomationDefinition } from "../automations.js";
import type { OntologyIR, QueryDocument, Expression, TypeDef } from "../ir/generated/types.js";

// These boundary schemas are derived from the same self-describing definitions
// that generate the portable TypeScript interfaces.
const schemas = compileEffectSchemas(definition).namedSchemas;
export const OntologyIRSchema = Schema.toEncoded(schemas.OntologyIR!) as Schema.Codec<OntologyIR>;
export const QueryDocumentSchema = Schema.toEncoded(schemas.QueryDocument!) as Schema.Codec<QueryDocument>;
export const ExpressionSchema = Schema.toEncoded(schemas.Expression!) as Schema.Codec<Expression>;
export const TypeDefSchema = Schema.toEncoded(schemas.TypeDef!) as Schema.Codec<TypeDef>;

export const AutomationDefinitionSchema = Schema.Struct({
    kind: Schema.Literal("onEnter"),
    query: QueryDocumentSchema,
    key: Schema.NonEmptyString,
    action: Schema.NonEmptyString,
    concurrency: Schema.optional(Schema.Int),
}) satisfies Schema.Codec<AutomationDefinition>;
