export * from "./ir/index.js";
export * from "./definition.js";
export * from "./lenses.js";
export * from "./records.js";
export * from "./module.js";
export * from "./workflow.js";
export {
    automationBuilder,
    analyzeAutomation,
    analyzeAutomationCatalog,
    type AutomationCatalog,
    type StoredAutomation,
    type AutomationDefinition,
    type ModuleAutomations,
} from "./automations.js";
export * from "./composition.js";
export * from "./egress.js";
export type { OntologyDefinition, OntologyObject, ObjectOf, PrimaryKeyOf, ParametersOf } from "./model.js";
export { certain, uncertain, type Uncertain } from "./utils/uncertain.js";
export type { ValidationIssue } from "./utils/validation.js";
export * as schema from "./author.js";
export type { OntologyReference, EgressReference } from "./utils/values.js";
export type { TypedOntology } from "./author.js";

export { ensureContent, slice, validByteRange, type AttachmentSlice, type ByteRange } from "./slice.js";
export type {
    OntologyClient,
    EffectOntologyClient,
    EgressClient,
    EffectEgressClient,
    EgressSocket,
    EgressMessage,
    EffectEgressSocket,
    EgressRequest,
    FunctionOntologyClient,
    EffectFunctionOntologyClient,
    ModuleEnvironment,
    FunctionContext,
    ParentObject,
} from "./client.js";
