export * from "@party-stack/ontology-spec";
export { module } from "@party-stack/ontology-storage/module";
export * from "./live/index.js";
export * from "./OntologyPullConfig.js";
export type { OntologyObject } from "@party-stack/ontology-spec";
export * from "./meta/pull.js";
export {
    editableMetadataOntology,
    type EditableMetadata,
    type PatchOntologyParameters,
} from "@party-stack/ontology-spec/meta";
export type {
    MetaOntology,
    LinkType as MetaLinkType,
    ObjectType as MetaObjectType,
    PropertyDef as MetaObjectProperty,
    ValueType as MetaValueType,
    ActionType as MetaActionType,
    Function as MetaFunction,
} from "@party-stack/ontology-spec/meta";
export { query as metaQuery } from "./meta/generated/query.js";
export { createMetaOntologyReplica, makeMetaOntologyReplica } from "./meta/generated/live.js";
export * from "./runtime/index.js";
export { createOntologyServerClient } from "./client.js";
export type {
    OntologyServerClient,
    OntologyEndpoint,
    OntologyEndpointOptions,
    OntologyAddress,
    ReferenceAddress,
    OntologyDescription,
    OntologyEndpointDefinition,
    OntologyEndpointDefinitionStatus,
} from "@party-stack/ontology-server/rpc";

export type { BackendError } from "@party-stack/ontology-backend";
