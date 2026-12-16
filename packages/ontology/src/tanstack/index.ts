export {
    localCollectionOptions,
    replicatedCollectionOptions,
    persistedCollectionOptions,
    makeLocalCollection,
    makeReplicatedCollection,
    scopedCollection,
} from "./collections.js";
export { createLocalCollection } from "./createLocalCollection.js";
export { storageSubset } from "./subset.js";
export type { BoundedWindowPolicies, BoundedWindowPolicy } from "./boundedWindows.js";
export { getCollectionDemands } from "./diagnostics.js";
export { ontologyCollections } from "./descriptors.js";
export type { OntologyCollectionDescriptors, OntologyLinkDefinitions } from "./descriptors.js";
export type { CollectionDemandDiagnostic } from "./diagnostics.js";
