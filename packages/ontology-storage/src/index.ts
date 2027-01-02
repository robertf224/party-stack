export { checkRetention, type StoreWrites, type Expiration, type WriteTarget } from "./ontology/batches.js";
export type {
    CapturePosition,
    CaptureTag,
    CapturedChange,
    CapturedCommit,
    NativeCapture,
    StoreCapture,
} from "./ontology/capture.js";
export { makeStorageModel } from "./ontology/model.js";
export type { StorageModel, ObjectStore, ObjectCodecs } from "./ontology/model.js";
export { OntologyStorage, makeOntologyStorage } from "./ontology/storage.js";
export type {
    StorageQuery,
    StorageQueryOptions,
    OntologyStorageService,
    StorageTransaction,
    ReadStorageTransaction,
} from "./ontology/storage.js";
export {
    field,
    where,
    eq,
    ne,
    lt,
    lte,
    gt,
    gte,
    inArray,
    contains,
    like,
    ilike,
    isNull,
    isUndefined,
    length,
    operand,
    fieldExpression,
    rowBinding,
    and,
    or,
    not,
} from "./model.js";
export type {
    Key,
    Scalar,
    Operand,
    Field,
    Index,
    Filter,
    Order,
    Cursor,
    Query,
    Row,
    AggregateQuery,
    AggregateResult,
} from "./model.js";
export { cursorOf, matchLike } from "./query/evaluate.js";
export { escapeLike, likePrefix, likeTokens, type LikeToken } from "@party-stack/ontology-spec/query/ir";
export { throughCursor } from "./query/cursorFilter.js";
export {
    candidateKeys,
    fieldValues,
    filterField,
    filterOperand,
    inValues,
    isComparison,
    lengthComparison,
    lengthEmptiness,
    mapFilterFields,
    rebindFilter,
} from "./query/filter.js";
export type { FilterOperand, ComparisonKind } from "./query/filter.js";
export { QuerySchema } from "./query/codec.js";
export { indexesForQuery, indexesForModule } from "./query/indexes.js";
export {
    OntologyStorageError,
    OntologyStorageErrorReason,
    BlobStorageError,
    QueryError,
    CodecError,
    UniqueConstraint,
    ManagedObjectConflict,
    SchemaMismatch,
    DefinitionMismatch,
    IndexError,
    TransactionError,
    ConfigurationError,
    StorageError,
} from "./errors.js";
/** Pure evaluation of the portable query IR for composed/staged snapshots. */
export { applyQuery as evaluateQuery } from "./query/evaluate.js";

export {
    ontologyDefinitionSignature,
    ontologyDefinitionSignatures,
    ontologyDefinitionContractSignature,
    ontologyDefinitionHash,
    ontologyDefinitionContractHash,
} from "./definition.js";

export {
    mapSources,
    collectReferences,
    containsOntologyReference,
    containsEgressReference,
} from "./ontology/references.js";
export { withObjectSources } from "./ontology/sources.js";
