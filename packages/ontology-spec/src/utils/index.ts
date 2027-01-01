export { moduleInput, moduleReferenceType } from "../ir/ontologyReference.js";
export { handleTypes } from "./handleTypes.js";
export * from "./links.js";
export { bindLookupScope, resolveLookupReference, type LookupScope } from "./lookup.js";
export * from "./paths.js";
export * from "./targets.js";
export * from "./types.js";
export * from "./uncertain.js";
export type * from "./validation.js";
export type * from "./values.js";
export {
    callerType,
    userObject,
    userObjectName,
    publicUserType,
    projectLifecycle,
    replicaOwner,
    handlerIdentity,
    userId,
    type UserId,
} from "./context.js";
export { aliasSurface, localName, type ContractAliases } from "./aliases.js";
