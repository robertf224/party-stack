export * from "@party-stack/ontology-spec";
export * from "./live/index.js";
export * from "./OntologyPullConfig.js";
export type { OntologyObject } from "@party-stack/ontology-spec";
export * from "./meta/pull.js";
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
export { createMetaLiveOntology } from "./meta/generated/live.js";
export * from "./runtime/index.js";
export { createOntologyClient } from "./client.js";
export type {
    OntologyServerClient,
    OntologyClient,
    OntologyClientOptions,
    OntologyDescription,
    OntologyClientDefinition,
    OntologyClientDefinitionStatus,
} from "@party-stack/ontology-server/rpc";

export type { BackendError } from "@party-stack/ontology-backend";
