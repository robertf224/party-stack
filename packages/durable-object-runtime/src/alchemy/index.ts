export { makeAlchemyOntology } from "./backend.js";
export type { AlchemyOntologyOptions } from "./backend.js";
export { makeR2Bytes, r2BytesLayer } from "../r2.js";
export type { R2BytesOptions } from "../r2.js";
export { OwnedOntologyDurableObject } from "./resource.js";
export type { OwnedOntologyDurableObjectOptions, AlchemyEncryptionKeys } from "./resource.js";

// Existing callers can migrate the package import independently of the factory name.
export {
    /** @deprecated Use OwnedOntologyDurableObject. */
    OwnedOntologyDurableObject as OntologyDurableObject,
    /** @deprecated Use OwnedOntologyDurableObjectOptions. */
    type OwnedOntologyDurableObjectOptions as OntologyDurableObjectOptions,
} from "./resource.js";
