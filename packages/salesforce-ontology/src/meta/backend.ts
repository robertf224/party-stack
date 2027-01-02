import {
    objectExecutor,
    makeOntologyBackend,
    BackendError,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import metaOntology from "@party-stack/ontology-spec/meta";
import { Cache, Context, Effect, Redacted, Schema } from "effect";
import { toBackendError } from "../salesforceErrors.js";
import { convertSalesforceMetaLinkTypes } from "./convertMetaLinkType.js";
import { convertStorageMetaNameQuery } from "./convertMetaLoadSubsetOptions.js";
import { convertSalesforceMetaObjectType } from "./convertMetaObjectType.js";
import { loadSalesforceActionTypes } from "./loadActions.js";
import { describeSObjects } from "./loadEntities.js";
import { loadSalesforceFunctions } from "./loadFunctions.js";
import type { SalesforceCrudActionTypeSelection } from "../crud.js";
import type { SalesforceClientService } from "@party-stack/salesforce-client";
export interface SalesforceMetadataBackendOptions {
    client: SalesforceClientService;
    /**
     * Optional allowlist of sObject API names for metadata loading.
     * Useful for scoped form pulls without describing the entire org.
     */
    objectTypeNames?: string[];
    /** Optional allowlist of autolaunched Flow API names. */
    flowActionTypeNames?: string[];
    /** Standard Salesforce operations modeled as mutating actions. */
    standardActionTypeNames?: string[];
    /** Standard Salesforce operations modeled as functions. */
    standardFunctionNames?: string[];
    /** Explicit CRUD actions to synthesize from sObject describe metadata. */
    crudActionTypes?: readonly SalesforceCrudActionTypeSelection[];
}

import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

// A metadata document can read one describe through several projections
// (object fields, links and synthesized actions). Share their result only
// within this read. A later query must observe changed data or permissions.
const describing = Context.Reference<SalesforceClientService | undefined>(
    "@party-stack/salesforce-ontology/Describing",
    { defaultValue: () => undefined }
);
const withDescribes = <A>(client: SalesforceClientService, run: Effect.Effect<A, BackendError>) =>
    Effect.gen(function* () {
        const objects = yield* Cache.make({
            capacity: Infinity,
            lookup: (name: string) => client.describeSObject(name),
        });
        const describeGlobal = yield* Effect.cached(client.describeGlobal);
        return yield* Effect.provideService(run, describing, {
            ...client,
            describeGlobal,
            describeSObject: (name) => Cache.get(objects, name),
        });
    });

export function makeSalesforceMetadataBackend(
    options: SalesforceMetadataBackendOptions & {
        requestBudget?: import("@party-stack/ontology-backend").RequestBudget;
    }
): OntologyBackendService {
    const unsupported = (operation: string) =>
        Effect.fail(
            new BackendError({
                operation,
                kind: "NotImplemented",
                message: "Metadata is read-only.",
                retryable: false,
            })
        );
    const backend = makeOntologyBackend({
        ir: metaOntology,
        requestBudget: options.requestBudget,
        name: "salesforce-metadata",
        sourceId: `salesforce-metadata:${options.client.instanceUrl}`,
        supportsIdempotency: false,
        applyAction: () => unsupported("applyAction"),
        executeFunction: () => unsupported("executeFunction"),
        execute: objectExecutor(
            Effect.fn("SalesforceMetadata.loadSubset")(function* (request: ObjectSubset) {
                const subset = yield* compileObjectSubset(metaOntology, request, undefined);
                const type = metaOntology.objectTypes.find((type) => type.name === subset.objectType);
                if (!type)
                    return yield* new BackendError({
                        operation: "loadSubset",
                        kind: "InvalidRequest",
                        message: "Unknown metadata object type.",
                        retryable: false,
                    });
                if (subset.objectType === "Ontology")
                    return {
                        complete: true,
                        rows: [{ key: "ontology", value: { id: "ontology" } }],
                        fulfilledSubset: objectSubset("Ontology"),
                    };
                const values: ReadonlyArray<unknown> = yield* Effect.gen(function* () {
                    const client = (yield* describing) ?? options.client;
                    const query = convertStorageMetaNameQuery(subset.query);
                    if (subset.objectType === "ValueType") return [];
                    // Windowing belongs after full predicate evaluation, never before residual filtering.
                    if (subset.objectType === "ActionType")
                        return yield* loadSalesforceActionTypes({ ...options, client }, query);
                    if (subset.objectType === "Function")
                        return yield* loadSalesforceFunctions({ ...options, client }, query);
                    const allowlist = options.objectTypeNames ? new Set(options.objectTypeNames) : undefined;
                    const names =
                        subset.objectType === "ObjectType" && query.type === "getBatch"
                            ? query.names.filter((name) => !allowlist || allowlist.has(name))
                            : (options.objectTypeNames ??
                              (yield* client.describeGlobal).sobjects
                                  .filter((type) => type.queryable)
                                  .map((type) => type.name));
                    const describes = yield* describeSObjects(client, names);
                    return subset.objectType === "ObjectType"
                        ? describes.map(convertSalesforceMetaObjectType)
                        : convertSalesforceMetaLinkTypes(describes);
                }).pipe(
                    Effect.catchTag("SalesforceError", (error) =>
                        Effect.fail(toBackendError("metadata.load")(error))
                    )
                );
                return {
                    complete: true,
                    fulfilledSubset: objectSubset(subset.objectType, {
                        where:
                            (subset.objectType === "ObjectType" &&
                                convertStorageMetaNameQuery(subset.query).type !== "getBatch") ||
                            subset.objectType === "LinkType" ||
                            subset.objectType === "ValueType"
                                ? undefined
                                : subset.query?.where,
                    }),
                    fetchedRows: values.length,
                    rows: yield* Effect.try({
                        try: () =>
                            values.map((value) => ({
                                key: Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Finite]))(
                                    (value as unknown as Record<string, unknown>)[type.primaryKey]
                                ),
                                value: value as unknown as Record<string, unknown>,
                            })),
                        catch: (cause) =>
                            new BackendError({
                                operation: "metadata.decode",
                                kind: "InvalidResponse",
                                message: "Salesforce returned invalid metadata.",
                                retryable: false,
                                cause: Redacted.make(cause),
                            }),
                    }),
                };
            })
        ),
    });
    return {
        ...backend,
        execute: (doc, opts) => withDescribes(options.client, backend.execute(doc, opts)),
    };
}
