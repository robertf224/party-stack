import {
    intersectReadLimits,
    queryHandler,
    liveQueryHandler,
    watchObjects,
    type ReadLimits,
} from "@party-stack/ontology-backend";
import {
    BackendError,
    classifyBackendFailure,
    projectBackendError,
    schemaValidationIssues,
} from "@party-stack/ontology-backend";
import { resolveReadActionParameters } from "@party-stack/ontology-backend/actions";
import {
    authorizeAction,
    CurrentActionAuthorization,
    CurrentQueryAuthorization,
    CurrentExecutionContext,
    policyView,
    policyIndexes,
    actionReferenceIssues,
} from "@party-stack/ontology-backend/policy";
import {
    boundedReader,
    queryExecutor,
    executeQuery,
    objectDocument,
} from "@party-stack/ontology-backend/query";
import {
    objectSubset,
    resolveSubsetSnapshot,
    compileObjectSubset,
} from "@party-stack/ontology-backend/subset";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { validatePolicy } from "@party-stack/ontology-spec/query/ir";
import { contextPartition, resolveType } from "@party-stack/ontology-spec/utils";
import { field, inArray } from "@party-stack/ontology-storage";
import { attachmentByteSource, collectAttachments } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Exit, Schema, Scope, Stream } from "effect";
import { projectOntologyDefinition } from "./definitionProjection.js";
import { errorContext, projectValidationReport } from "./errorProjection.js";
import { projectPolicyDefinition, validateContext } from "./policyDefinition.js";
import { policyWatches } from "./policyWatches.js";
import { receiptPolicyProof } from "./receiptPolicy.js";
import type {
    ActionRequest,
    ActionReceipt,
    OntologyBackendService,
    ValidationReport,
} from "@party-stack/ontology-backend";
import type { OwnedReadTransaction, OwnedStorageService } from "@party-stack/ontology-backend/owned";
import type { QueryReader } from "@party-stack/ontology-backend/query";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

export interface OntologyProjectionOptions {
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly context: Record<string, unknown>;
}
const unavailable = (operation: string) =>
    new BackendError({
        operation,
        kind: "NotFound",
        message: "Resource not found.",
        retryable: false,
        actionOutcome: "not-committed",
    });
const permitted = (check: { certain: boolean; value?: unknown }) => check.certain && check.value === true;

/** IR is the only domain permission contract. Never inherit privileged journals,
 * selected delivery or speculative state through a row-filtered binding.
 */
export const projectOntologyBackend = Effect.fn("Ontology.projectBackend")(function* (
    input: OntologyProjectionOptions,
    execution: "owned" | "upstream" = "upstream"
) {
    const codec = Table.make<OntologyIR>({ name: "bound-ontology-definition" });
    const sourceIr = yield* Effect.try({
        try: () => codec.decode(codec.encode(input.ir)),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid portable ontology definition.",
                retryable: false,
            }),
    });
    const options = { ...input, ir: sourceIr, errors: "projected" as const };
    const { backend } = options;
    const issues = validatePolicy(options.ir);
    if (!options.ir.policy || issues.length)
        return yield* new BackendError({
            operation: "policy",
            kind: "InvalidConfiguration",
            message: "A valid ontology policy is required for a projected view.",
            issues,
            retryable: false,
        });
    const context = yield* validateContext(options.ir, options.context);
    const storage = "storage" in backend ? (backend.storage as OwnedStorageService) : undefined;
    const remoteReader = (readLimits?: ReadLimits): QueryReader => ({
        ir: options.ir,
        loadSubset: (type, query) => {
            const subset = objectSubset(type, query);
            return backend.query(subset, { readLimits }).pipe(
                Effect.flatMap((snapshot) => resolveSubsetSnapshot(options.ir, subset, snapshot)),
                Effect.flatMap(({ snapshot }) =>
                    snapshot.complete
                        ? Effect.succeed(snapshot.rows)
                        : Effect.fail(
                              new BackendError({
                                  operation: "query",
                                  kind: "InvalidResponse",
                                  retryable: false,
                                  message: "Query evaluation requires a complete subset snapshot.",
                              })
                          )
                )
            );
        },
    });
    const sourceReader = remoteReader();
    const definition = yield* projectPolicyDefinition({ ...options, context, reader: sourceReader });
    const ir = definition.ir;
    const boundIr = definition.specialized;
    if (storage)
        yield* storage.transaction((tx) =>
            Effect.forEach(
                policyIndexes(boundIr),
                ({ objectType, index }) => tx.ensureIndex(objectType, index),
                { discard: true }
            )
        );

    const reader = { ...sourceReader, ir: boundIr };
    const withRead = <A>(
        work: (reader: QueryReader) => Effect.Effect<A, BackendError>,
        document?: QueryDocument,
        readLimits?: ReadLimits
    ): Effect.Effect<A, BackendError> =>
        storage
            ? storage.read(
                  (tx) =>
                      work({
                          ir: boundIr,
                          loadSubset: (type, query) => tx.loadSubset(type, query),
                          loadGroupedSubset: tx.loadGroupedSubset,
                      }),
                  document && { ir, document }
              )
            : work(readLimits ? { ...remoteReader(readLimits), ir: boundIr } : reader);
    const proveIdentity = receiptPolicyProof(boundIr, context);
    const projectAffected = Effect.fn("Ontology.projectReceipt")(function* (
        affected: NonNullable<ActionReceipt["affected"]>
    ) {
        const targets = affected.filter((target) =>
            ir.objectTypes.some((type) => type.name === target.objectType)
        );
        const fallback = targets.map(({ objectType, keys }) => ({
            objectType,
            ...(keys?.length === 0 ? { keys: [] } : {}),
        }));
        if (!targets.length) return fallback;
        // Additional invocation reads do not grant visibility to receipt IDs.
        // Only the caller's base object policy can justify exposing these keys.
        return yield* Effect.gen(function* () {
            const proofs = yield* Effect.forEach(targets, (target) =>
                Effect.forEach(target.keys ?? [], (key) => proveIdentity(target.objectType, key))
            );
            if (targets.every((target, i) => !target.keys || proofs[i]!.every(Boolean))) return targets;
            return yield* withRead(
                Effect.fnUntraced(function* (source) {
                    const view = yield* policyView(source, context);
                    return yield* Effect.forEach(
                        targets,
                        Effect.fnUntraced(function* (target, index) {
                            if (!target.keys) return { objectType: target.objectType };
                            const object = ir.objectTypes.find((type) => type.name === target.objectType)!;
                            const visible = new Set(target.keys.filter((_, i) => proofs[index]![i]));
                            const unresolved = target.keys.filter((key) => !visible.has(key));
                            for (let offset = 0; offset < unresolved.length; offset += 128) {
                                const rows = yield* view.tx.loadSubset(target.objectType, {
                                    where: inArray(
                                        field(object.primaryKey),
                                        unresolved.slice(offset, offset + 128)
                                    ),
                                });
                                for (const row of rows) visible.add(row.key);
                            }
                            return target.keys.every((key) => visible.has(key))
                                ? { objectType: target.objectType, keys: target.keys }
                                : { objectType: target.objectType };
                        })
                    );
                })
            );
        }).pipe(
            Effect.catchCause((cause) =>
                // An optional proof must not turn a committed action into a failed
                // submission. Missing/deleted/hidden keys retain type-wide read-back.
                Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(fallback)
            )
        );
    });
    const schemas = yield* Effect.try({
        try: () => compileEffectSchemas(options.ir),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid policy source schemas.",
                retryable: false,
            }),
    });
    const publicSchemas = yield* Effect.try({
        try: () => compileEffectSchemas(ir),
        catch: () =>
            new BackendError({
                operation: "policy",
                kind: "InvalidConfiguration",
                message: "Invalid projected schemas.",
                retryable: false,
            }),
    });
    const projection = { ir, errors: options.errors, upstreamErrors: true };
    const watches = policyWatches(backend, boundIr);
    const projectFailure = (name: string, error: BackendError) =>
        projectBackendError(
            error.kind === "Forbidden" ? unavailable(name) : error,
            options.errors,
            errorContext(projection, name)
        );
    const expose = <A, R>(name: string, work: Effect.Effect<A, BackendError, R>) =>
        work.pipe(Effect.mapError((error) => projectFailure(name, error)));
    const authorized = Effect.fnUntraced(function* (
        source: QueryReader,
        name: string,
        parameters: Record<string, unknown>,
        known?: ReadonlySet<string>
    ) {
        if (!ir.actionTypes.some((a) => a.name === name)) return yield* unavailable("applyAction");
        return yield* authorizeAction(source, context, name, parameters, known);
    });
    const actionHook = Effect.fnUntraced(function* (tx: OwnedReadTransaction, request: ActionRequest) {
        const result = yield* authorized(
            { ir: boundIr, loadSubset: (type, query) => tx.loadSubset(type, query) },
            request.name,
            request.parameters
        );
        if (!permitted(result.check)) return yield* unavailable("applyAction");
        return { parameters: result.parameters, read: result.read };
    });
    const functionRead = Effect.fnUntraced(function* (
        source: QueryReader,
        name: string,
        parameters: Record<string, unknown>
    ) {
        const rule = boundIr.policy?.functions?.find((q) => q.function === name);
        const query = boundIr.functions.find((q) => q.name === name);
        if (!rule || !query || !ir.functions.some((q) => q.name === name))
            return yield* unavailable("executeFunction");
        const check = yield* queryExecutor({
            reader: source,
            context,
            inputs: parameters,
            inputDefinitions: query.parameters,
        }).evaluate(rule.check);
        if (!permitted(check)) return yield* unavailable("executeFunction");
        return (yield* policyView(source, context, {
            additionalObjects: rule.additionalObjects,
            inputs: parameters,
            inputDefinitions: query.parameters,
        })).tx;
    });
    const projected: OntologyBackendService = {
        name: backend.name,
        sourceId: backend.sourceId,
        supportsIdempotency: backend.supportsIdempotency,
        readLimits: backend.readLimits,
        actionCapabilities: backend.actionCapabilities?.filter((a) =>
            ir.actionTypes.some((t) => t.name === a.name)
        ),

        query: queryHandler(
            (document, settings) =>
                expose(
                    "query",
                    withRead(
                        Effect.fnUntraced(function* (source) {
                            const view = yield* policyView(source, context);
                            const snapshot = storage && view.forSnapshotQuery(ir);
                            return yield* executeQuery(document, {
                                reader: boundedReader(
                                    snapshot ?? { ...view.reader, ir },
                                    intersectReadLimits(backend.readLimits, settings?.readLimits)
                                ),
                                context: definition.context,
                                inputs: settings?.inputs,
                                canReadProperty: snapshot ? undefined : view.canReadProperty,
                            }).pipe(Effect.map((result) => result.value));
                        }),
                        document,
                        settings?.readLimits
                    )
                ),
            (request, settings) =>
                expose(
                    "loadSubset",
                    withRead(
                        Effect.fnUntraced(function* (source) {
                            // Paths outside the projected schema are unavailable, without exposing validation details.
                            const subset = yield* compileObjectSubset(ir, request, context).pipe(
                                Effect.mapError((error) =>
                                    error.kind === "InvalidRequest" ? unavailable("loadSubset") : error
                                )
                            );
                            return yield* policyView(source, context).pipe(
                                Effect.flatMap((view) =>
                                    boundedReader(
                                        view.reader,
                                        intersectReadLimits(backend.readLimits, settings?.readLimits)
                                    ).loadSubset(subset.objectType, subset.query)
                                ),
                                Effect.map((rows) => ({ rows, complete: true }))
                            );
                        }),
                        objectDocument(request),
                        settings?.readLimits
                    )
                )
        ),
        applyAction: (request) =>
            expose(
                request.name,
                Effect.gen(function* () {
                    if (!ir.actionTypes.some((a) => a.name === request.name))
                        return yield* unavailable("applyAction");
                    const parameters = storage
                        ? request.parameters
                        : yield* withRead(
                              Effect.fnUntraced(function* (source) {
                                  const result = yield* authorized(source, request.name, request.parameters);
                                  const parsed = yield* Schema.decodeUnknownEffect(
                                      Schema.toEncoded(schemas.actionParameterSchemas[request.name]!)
                                  )(result.parameters).pipe(
                                      Effect.mapError(
                                          (error) =>
                                              new BackendError({
                                                  operation: "applyAction",
                                                  kind: "ValidationFailed",
                                                  message: "Action parameters do not match their definition.",
                                                  issues: schemaValidationIssues(error),
                                                  retryable: false,
                                                  actionOutcome: "not-committed",
                                              })
                                      )
                                  );
                                  const issues = yield* actionReferenceIssues(
                                      boundIr,
                                      boundIr.actionTypes.find((a) => a.name === request.name)!.parameters,
                                      parsed,
                                      result.read
                                  );
                                  if (issues.length)
                                      return yield* new BackendError({
                                          operation: "applyAction",
                                          kind: "ValidationFailed",
                                          message: "Submission failed validation.",
                                          issues,
                                          retryable: false,
                                          actionOutcome: "not-committed",
                                      });
                                  if (!permitted(result.check)) return yield* unavailable("applyAction");
                                  return parsed;
                              })
                          );
                    const receipt = yield* backend.applyAction({ ...request, parameters }).pipe(
                        Effect.provideService(CurrentActionAuthorization, {
                            scope: partition,
                            parameterSchemas: publicSchemas.actionParameterSchemas,
                            apply: actionHook,
                        }),
                        Effect.provideService(
                            CurrentExecutionContext,
                            execution === "owned" ? context : undefined
                        )
                    );
                    return {
                        operationId: receipt.operationId,
                        outcome: receipt.outcome,
                        result: receipt.result,
                        attachmentIdMappings: receipt.attachmentIdMappings,
                        affected: receipt.affected && (yield* projectAffected(receipt.affected)),
                        affectedComplete: receipt.affectedComplete,
                    };
                })
            ),
        validateAction: (name, values, settings) =>
            expose(
                name,
                withRead(
                    Effect.fnUntraced(function* (source): Effect.fn.Return<ValidationReport, BackendError> {
                        const result = yield* authorized(
                            source,
                            name,
                            values,
                            settings?.knownParameters ? new Set(settings.knownParameters) : undefined
                        );
                        const action = boundIr.actionTypes.find((a) => a.name === name)!;
                        const fields = settings?.knownParameters
                            ? action.parameters.filter((p) => result.knownInputs.has(p.name))
                            : action.parameters;
                        const schema =
                            fields === action.parameters
                                ? schemas.actionParameterSchemas[name]!
                                : compileEffectSchemas({
                                      ...boundIr,
                                      actionTypes: [{ ...action, parameters: fields }],
                                  }).actionParameterSchemas[name]!;
                        const parsed = yield* Effect.result(
                            Schema.decodeUnknownEffect(Schema.toEncoded(schema))(result.parameters)
                        );
                        if (parsed._tag === "Failure")
                            return projectValidationReport(
                                {
                                    certain: true,
                                    value: { kind: "err", value: schemaValidationIssues(parsed.failure) },
                                },
                                projection,
                                name
                            );
                        const refs = yield* actionReferenceIssues(
                            boundIr,
                            fields,
                            parsed.success,
                            result.read
                        );
                        if (refs.length)
                            return projectValidationReport(
                                { certain: true, value: { kind: "err", value: refs } },
                                projection,
                                name
                            );
                        if (result.check.certain && !result.check.value)
                            return yield* unavailable("validateAction");
                        if (!result.check.certain) return { certain: false };
                        const report =
                            !storage && backend.validateAction
                                ? yield* backend.validateAction(
                                      name,
                                      result.parameters,
                                      settings?.knownParameters
                                          ? { knownParameters: [...result.knownInputs] }
                                          : undefined
                                  )
                                : { certain: false as const };
                        return projectValidationReport(report, projection, name);
                    })
                )
            ),
        resolveActionParameters: (name, values) =>
            expose(
                name,
                withRead(
                    Effect.fnUntraced(function* (source) {
                        const result = yield* authorized(source, name, values, new Set(Object.keys(values)));
                        const resolutionIr = projectOntologyDefinition({
                            ir: { ...options.ir, policy: undefined },

                            context: definition.context,

                            allowedObjectTypeProperties: Object.fromEntries(
                                ir.objectTypes.map((t) => [t.name, t.properties.map((p) => p.name)])
                            ),
                            visibleActionTypes: ir.actionTypes.map((a) => a.name),
                            visibleFunctions: [],
                            fixedActionParameterValues: definition.fixed,
                            projectFixedActionParameterValuesInDefaults: true,
                            filterSchemaByAuthorization: true,
                        });
                        const resolved = yield* resolveReadActionParameters({
                            ir: resolutionIr,
                            name,
                            context: definition.context,
                            parameters: result.parameters,
                            read: (yield* policyView(source, context)).tx,
                        });
                        const visible = new Set(
                            ir.actionTypes.find((a) => a.name === name)!.parameters.map((p) => p.name)
                        );
                        return Object.fromEntries(
                            Object.entries(resolved).filter(([key]) => visible.has(key))
                        );
                    })
                )
            ),
        executeFunction: (...call) =>
            expose(
                call[0],
                Effect.gen(function* () {
                    const [name, parameters] = call;
                    if (!storage) yield* withRead((source) => functionRead(source, name, parameters));
                    return yield* backend.executeFunction(...call).pipe(
                        Effect.provideService(CurrentQueryAuthorization, (tx, name, parameters) =>
                            functionRead(
                                { ir: boundIr, loadSubset: (type, query) => tx.loadSubset(type, query) },
                                name,
                                parameters
                            )
                        ),
                        Effect.provideService(
                            CurrentExecutionContext,
                            execution === "owned" ? context : undefined
                        )
                    );
                })
            ),
        watch:
            backend.watch || backend.changes?.watch || backend.check
                ? watchObjects((subset) => {
                      const watched = watches.watch(subset);
                      if (!watched) return undefined;
                      return Effect.gen(function* () {
                          const scope = yield* Scope.fork(yield* Effect.scope);
                          return yield* Scope.provide(
                              Effect.gen(function* () {
                                  const stream = yield* watched;
                                  yield* projected.query(subset);
                                  return stream.pipe(
                                      Stream.mapError((error) => projectFailure("watchSubset", error))
                                  );
                              }),
                              scope
                          ).pipe(
                              Effect.onExit((exit) =>
                                  Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void
                              )
                          );
                      }).pipe(Effect.mapError((error) => projectFailure("watchSubset", error)));
                  })
                : undefined,
        refresh: watches.refresh,
    };
    const sourceRow = Effect.fnUntraced(function* (
        source: { objectType: string; primaryKey: string | number; property: string } | undefined
    ) {
        const object = ir.objectTypes.find((t) => t.name === source?.objectType);
        const property = object?.properties.find((p) => p.name === source?.property);
        if (!source || !object || !property) return yield* unavailable("property.read");
        const value = yield* withRead((reader) =>
            policyView(reader, context).pipe(
                Effect.flatMap((view) => view.tx.get(object.name, source.primaryKey))
            )
        );
        if (!value || !Object.hasOwn(value, property.name)) return yield* unavailable("property.read");
        return { value: value[property.name], property };
    });
    const attachments = backend.attachments && {
        read: (
            value: Parameters<NonNullable<OntologyBackendService["attachments"]>["read"]>[0],
            settings?: Parameters<NonNullable<OntologyBackendService["attachments"]>["read"]>[1]
        ) =>
            expose(
                "attachment.read",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    if (
                        !collectAttachments(ir, row.property.type, row.value).some(
                            (entry) => entry.attachment.id === value.id
                        )
                    )
                        return yield* unavailable("attachment.read");
                    const source = attachmentByteSource(yield* backend.attachments!.read(value, settings));
                    return {
                        ...source,
                        stream: source.stream.pipe(
                            Stream.mapError((cause) =>
                                projectFailure(
                                    "attachment.read",
                                    classifyBackendFailure("attachment.read", cause)
                                )
                            )
                        ),
                    };
                })
            ),
        metadata: (
            value: Parameters<NonNullable<OntologyBackendService["attachments"]>["metadata"]>[0],
            settings?: Parameters<NonNullable<OntologyBackendService["attachments"]>["metadata"]>[1]
        ) =>
            expose(
                "attachment.metadata",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    if (
                        !collectAttachments(ir, row.property.type, row.value).some(
                            (entry) => entry.attachment.id === value.id
                        )
                    )
                        return yield* unavailable("attachment.metadata");
                    return yield* backend.attachments!.metadata(value, settings);
                })
            ),
    };
    const encrypted = backend.encrypted && {
        decrypt: (value: Parameters<NonNullable<OntologyBackendService["encrypted"]>["decrypt"]>[0]) =>
            expose(
                "decrypt",
                Effect.gen(function* () {
                    const row = yield* sourceRow(value.source);
                    let type = resolveType(ir, row.property.type);
                    while (type.kind === "optional") type = resolveType(ir, type.value.type);
                    if (
                        type.kind !== "encrypted" ||
                        !row.value ||
                        typeof row.value !== "object" ||
                        !("ciphertext" in row.value) ||
                        row.value.ciphertext !== value.ciphertext
                    )
                        return yield* unavailable("decrypt");
                    return yield* backend.encrypted!.decrypt(value);
                })
            ),
    };
    const partition = yield* Effect.try({
        try: () => contextPartition(options.ir, context),
        catch: () =>
            new BackendError({
                operation: "context.partition",
                kind: "InvalidConfiguration",
                message: "Invalid context partition binding.",
                retryable: false,
            }),
    });
    const replication =
        storage?.projectReplication &&
        (yield* storage.projectReplication({
            ir: boundIr,
            context,
            visible: ir,
            visibleContext: definition.context,
        }));
    const visibleBackend: OntologyBackendService = {
        ...projected,
        attachments,
        encrypted,
        changes: replication && {
            mode: replication.changes.mode,
            pull: (request) => expose("changes", replication.changes.pull(request)),
            watch:
                replication.changes.watch &&
                expose(
                    "changes",
                    replication.changes.watch.pipe(
                        Effect.map((events) =>
                            events.pipe(Stream.mapError((error) => projectFailure("changes", error)))
                        )
                    )
                ),
        },
        // Never forward the provider's raw result stream. Ordinary views are
        // planned over the same authorized reads and watches as finite queries.
        liveQuery:
            replication &&
            liveQueryHandler(undefined, (document, settings) =>
                expose(
                    "liveQuery",
                    replication.liveQuery(document, settings).pipe(
                        Effect.map((opened) => ({
                            frames: opened.frames.pipe(
                                Stream.mapError((error) => projectFailure("liveQuery", error))
                            ),
                            acknowledge: (position) => expose("acknowledge", opened.acknowledge(position)),
                        }))
                    )
                )
            ),
        acknowledgeDelivery: replication && {
            committed: (position) =>
                expose("acknowledge", replication.acknowledgeDelivery.committed(position)),
        },
    };
    return {
        backend: visibleBackend,
        ir,
        context: definition.context,
        // The caller authenticated this principal before constructing the view.
        // This gate only keeps private/admin protocol methods off that endpoint.
        authorize: (request: import("./rpc.js").OntologyRpcRequest) =>
            (replication &&
                (request.operation === "PullChanges" ||
                    request.operation === "WatchChanges" ||
                    (request.operation === "LiveQuery" && !request.client) ||
                    (request.operation === "AckDelivery" && request.kind === "committed"))) ||
            [
                "Describe",
                "Query",
                "Watch",
                "ApplyAction",
                "ValidateAction",
                "ResolveActionParameters",
                "ExecuteFunction",
                "ReadAttachment",
                "AttachmentMetadata",
                "Decrypt",
            ].includes(request.operation)
                ? Effect.void
                : Effect.fail(unavailable(request.operation)),
    };
});
