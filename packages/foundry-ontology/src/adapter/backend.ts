import { makeObjectSetWatcher } from "@party-stack/foundry-client/object-set-watcher";
import {
    BackendError,
    objectRead,
    watchObjects,
    makeOntologyBackend,
    readBudget,
    namedRows,
    type Scan,
    readLimitExceeded,
    resolveReadLimits,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { QuerySchema } from "@party-stack/ontology-storage";
import { fieldValues } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, Queue, Schema, Stream, Redacted } from "effect";
import { inexactCursor, readWithinBudget, unsortableProperties } from "./boundedWindow.js";
import { aggregateFoundryObjects, FoundryAggregateUnsupported } from "./foundryAggregate.js";
import { classifyFoundryFailure, foundryErrorName } from "./foundryErrors.js";
import { searchFoundryObjectPage, searchFoundryObjects } from "./foundryObjectSearch.js";
import { loadWindow, planWindow } from "./orderedWindow.js";
import { loadSelectableStructFields, needsHints, structFields } from "./structFields.js";
import { analyzeSubsetFilter, arrayProperties, nullFreeProperties, subsetFilter } from "./subsetFilter.js";
import type { WindowPlan, WindowProperties, WindowResult, WindowSearch } from "./orderedWindow.js";
import type { Actions } from "@osdk/foundry.ontologies";
import type { OntologyClient } from "@party-stack/foundry-client";
import type {
    ObjectSetSubscriptionMessage,
    WatcherError,
} from "@party-stack/foundry-client/object-set-watcher";
import type {
    OntologyBackendService,
    ActionRequest,
    ActionReceipt,
    SourceQueryPlan,
    SubsetWatchChange,
    SubsetWatchEvent,
} from "@party-stack/ontology-backend";
import type { AttachmentUpload, BackendSnapshot } from "@party-stack/ontology-backend";
import type { ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { AggregateSubset, ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Filter, Query } from "@party-stack/ontology-storage";

const KeySchema = Schema.Union([Schema.String, Schema.Finite]);
/** The distinct primary keys an `eq` or `in` filter names. */
const namedKeys = (
    filter: Filter | undefined,
    primaryKey: string
): readonly (string | number)[] | undefined => {
    const values = fieldValues(filter, [primaryKey]);
    return values?.every(Schema.is(KeySchema)) ? [...new Set(values)] : undefined;
};
const ObjectTarget = Schema.Struct({ objectType: Schema.String, primaryKey: Schema.Unknown });
const ActionResult = Schema.Struct({
    operationId: Schema.optional(Schema.String),
    edits: Schema.optional(
        Schema.Union([
            Schema.Struct({
                type: Schema.Literal("largeScaleEdits"),
                editedObjectTypes: Schema.Array(Schema.String),
            }),
            Schema.Struct({
                type: Schema.Literal("edits"),
                edits: Schema.Array(
                    Schema.Union([
                        Schema.Struct({
                            type: Schema.Literals(["addObject", "modifyObject", "deleteObject"]),
                            ...ObjectTarget.fields,
                        }),
                        Schema.Struct({
                            type: Schema.Literals(["addLink", "deleteLink"]),
                            aSideObject: ObjectTarget,
                            bSideObject: ObjectTarget,
                        }),
                    ])
                ),
            }),
        ])
    ),
});
const invalidResponse = (operation: string, cause: unknown) =>
    new BackendError({
        operation,
        kind: "InvalidResponse",
        message: "Foundry returned an invalid response.",
        retryable: false,
        actionOutcome: "unknown",
        cause: Redacted.make(cause),
    });
const unavailable = (cause: unknown) => classifyFoundryFailure("foundry.sync", cause);

/** Each logical object set has its own acknowledgement. Pump before returning so
 * changes between that acknowledgement and the snapshot read remain observable.
 */
/** Foundry asked clients to shed subscriptions; do not reconnect for a while. */
export const foundryWatchQosRetryMs = 2 * 60_000;
/** How long to wait for an object type's render hints before keeping its string struct-field comparisons local. */
const selectableLookupMs = 10_000;
/** How long after a failed render-hint lookup reads go ahead without asking again. */
const selectableRetryMs = 60_000;
/** Foundry's error code (e.g. `PERMISSION_DENIED`) from a rejected subscription's errors. */
const subscriptionErrorCode = (detail: unknown): string | undefined => {
    if (!Array.isArray(detail)) return undefined;
    for (const error of detail) {
        const args = (error as { args?: unknown } | null)?.args;
        if (!Array.isArray(args)) continue;
        const code = args.find(
            (arg): arg is { name: "errorCode"; value: string } =>
                (arg as { name?: unknown } | null)?.name === "errorCode" &&
                typeof (arg as { value?: unknown }).value === "string"
        );
        if (code) return code.value;
    }
    return undefined;
};
const rejectedKind = (code: string | undefined) =>
    code === "UNAUTHORIZED"
        ? "Unauthenticated"
        : code === "PERMISSION_DENIED"
          ? "Forbidden"
          : code === "NOT_FOUND"
            ? "NotFound"
            : "InvalidRequest";

/** Keep Foundry's reported reason. A rejected object set will not start working on
 * retry, so it is terminal; QoS backs off for minutes; a closure may reopen.
 * Permission rejections are `Forbidden`: the signed-in user's token works, but this
 * application or user may not use Foundry's subscription API. An expired token is
 * `Unauthenticated`, so watches wait for the connection to authenticate again. */
export const subscriptionStateError = (
    message: Extract<ObjectSetSubscriptionMessage, { type: "state" }>
): BackendError => {
    const reason = message.reason?.message;
    const cause = message.reason?.detail === undefined ? undefined : Redacted.make(message.reason.detail);
    switch (message.status) {
        case "error": {
            const code = subscriptionErrorCode(message.reason?.detail);
            const summary = [reason, code].filter(Boolean).join(", ");
            return new BackendError({
                operation: "foundry.watchSubset",
                kind: rejectedKind(code),
                retryable: false,
                message: `Foundry rejected the object-set subscription${summary ? `: ${summary}` : "."}`,
                cause,
            });
        }
        case "qos":
            return new BackendError({
                operation: "foundry.watchSubset",
                kind: "RateLimited",
                retryable: true,
                retryAfterMs: foundryWatchQosRetryMs,
                message: `Foundry asked to reduce object-set subscriptions${reason ? `: ${reason}` : "."}`,
                cause,
            });
        default:
            return new BackendError({
                operation: "foundry.watchSubset",
                kind: "Unavailable",
                retryable: true,
                message: `The Foundry object-set subscription closed${reason ? `: ${reason}` : "."}`,
                cause,
            });
    }
};

type ObjectSetChange = Extract<ObjectSetSubscriptionMessage, { type: "change" }>["updates"][number];
/** Foundry reports an object entering or changing in the subscribed set with its
 * subscribed properties, and an object leaving it without saying whether it was
 * deleted. Anything else, or anything that cannot be decoded, is only a hint. */
export const foundryWatchChanges = (
    updates: readonly ObjectSetChange[],
    objectType: string,
    primaryKey: string,
    decodeObject: (objectType: string, value: Record<string, unknown>) => Record<string, unknown>
): SubsetWatchEvent => {
    const changes: SubsetWatchChange[] = [];
    for (const update of updates) {
        if (update.type !== "object") return undefined;
        const raw = update.object as Record<string, unknown>;
        if (raw.__apiName !== undefined && raw.__apiName !== objectType) return undefined;
        try {
            if (update.state === "ADDED_OR_UPDATED") {
                const value = decodeObject(objectType, raw);
                const key = value[primaryKey];
                if (!Schema.is(KeySchema)(key)) return undefined;
                changes.push({ kind: "put", key, value });
            } else {
                const key = decodeObject(objectType, { [primaryKey]: raw[primaryKey] ?? raw.__primaryKey })[
                    primaryKey
                ];
                if (!Schema.is(KeySchema)(key)) return undefined;
                changes.push({ kind: "exit", key });
            }
        } catch {
            return undefined;
        }
    }
    return changes.length ? { changes } : undefined;
};

const acquireWatch = Effect.fn("Foundry.acquireWatch")(function* (
    messages: Stream.Stream<ObjectSetSubscriptionMessage, WatcherError>,
    decode: (updates: readonly ObjectSetChange[]) => SubsetWatchEvent
) {
    const ready = yield* Deferred.make<void, BackendError>();
    // Row changes cannot be coalesced or dropped; hints can, but keep them in order.
    const events = yield* Effect.acquireRelease(Queue.unbounded<SubsetWatchEvent, BackendError>(), (queue) =>
        Queue.shutdown(queue).pipe(Effect.asVoid)
    );
    const interrupted = () =>
        new BackendError({
            operation: "foundry.watchSubset",
            kind: "Unavailable",
            retryable: true,
            message: "The Foundry object-set subscription is no longer active.",
        });
    const receive = Stream.runForEach(messages, (message) => {
        if (message.type === "change")
            return Queue.offer(events, decode(message.updates)).pipe(Effect.asVoid);
        if (message.type !== "state") return Queue.offer(events, undefined).pipe(Effect.asVoid);
        return message.status === "open"
            ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
            : Effect.fail(subscriptionStateError(message));
    }).pipe(
        Effect.mapError(unavailable),
        Effect.andThen(Effect.fail(interrupted())),
        Effect.catchCause((cause) =>
            Deferred.failCause(ready, cause).pipe(
                Effect.andThen(Queue.failCause(events, cause)),
                Effect.asVoid
            )
        )
    );
    yield* Effect.forkScoped(receive, { startImmediately: true });
    yield* Deferred.await(ready);
    return Stream.fromQueue(events);
});

/** One scoped watcher multiplexes the live object types used by this binding.
 * Watch messages report row changes or invalidate snapshots; they do not pretend to
 * be durable journal cursors.
 */
export const makeFoundryBackend = Effect.fn("FoundryBackend.make")(function* (options: {
    client: OntologyClient;
    ir: OntologyIR;
    context: Record<string, unknown>;
    watch?: boolean;
    /** How many rows one object read may fetch (see `ReadLimits`). Default 2. */
    maxOverfetchFactor?: number;
    /** Default 10,000. `Infinity`, with `maxOverfetchFactor` set to `Infinity`, holds reads to no limit. */
    maxUnboundedRows?: number;
    users?: {
        objectType: string;
        /** Stops once it has more than `maxRows` users, when given. */
        loadSubset: (
            query: Query,
            signal: AbortSignal,
            options?: { readonly maxRows?: number }
        ) => Promise<BackendSnapshot>;
    };
    submitAction: (invocation: ActionRequest) => Effect.Effect<
        | {
              result: Awaited<ReturnType<typeof Actions.applyWithOverrides>> & { operationId?: string };
              attachmentIdMappings: readonly { localId: string; remoteId: string }[];
          }
        /** An earlier attempt with the same idempotency key committed the action. */
        | { alreadyCompleted: { providerOperationId?: string } },
        BackendError
    >;
    streamFunction?: OntologyBackendService["streamFunction"];
    executeFunction?: (
        name: string,
        parameters: Record<string, unknown>,
        attachmentUploads?: readonly AttachmentUpload[]
    ) => Effect.Effect<unknown, BackendError>;
    attachments?: OntologyBackendService["attachments"];
    encrypted?: OntologyBackendService["encrypted"];
    decodeObject: (objectType: string, value: Record<string, unknown>) => Record<string, unknown>;
    /** Decodes one Foundry property value, for aggregate group keys and MIN/MAX results. */
    decodeValue?: (type: TypeDef, value: unknown) => unknown;
}) {
    const limits = resolveReadLimits(options);
    if (limits instanceof BackendError) return yield* limits;

    const watcher =
        options.watch === false
            ? undefined
            : yield* makeObjectSetWatcher(options.client).pipe(Effect.mapError(unavailable));
    // Which string struct fields Foundry compares exactly, from each object type's render
    // hints, asked only when a filter compares a struct field that needs one. A successful
    // lookup is kept for the backend's lifetime. A failed or slow one marks none exact, and for
    // a minute after it reads go ahead without asking: they filter those fields locally, and an
    // aggregate that needs one of their comparisons is refused.
    const selectable = new Map<string, ReadonlySet<string>>();
    const pending = new Map<string, Promise<ReadonlySet<string>>>();
    const failedHints = new Map<string, { at: number; error: BackendError }>();
    const structsOf = (definition: ObjectTypeDef, ...filters: unknown[]) => {
        const known = selectable.get(definition.name);
        const unhinted = structFields(options.ir, definition, known);
        const failed = failedHints.get(definition.name);
        if (
            known ||
            !needsHints(unhinted, ...filters) ||
            (failed !== undefined && Date.now() - failed.at < selectableRetryMs)
        )
            return Effect.succeed(unhinted);
        return Effect.tryPromise({
            try: () => {
                let lookup = pending.get(definition.name);
                if (!lookup) {
                    lookup = loadSelectableStructFields(
                        options.client,
                        definition.name,
                        AbortSignal.timeout(selectableLookupMs)
                    ).finally(() => pending.delete(definition.name));
                    pending.set(definition.name, lookup);
                }
                return lookup;
            },
            catch: (cause) => cause,
        }).pipe(
            Effect.tap((names) =>
                Effect.sync(() => {
                    failedHints.delete(definition.name);
                    selectable.set(definition.name, names);
                })
            ),
            Effect.map((names) => structFields(options.ir, definition, names)),
            Effect.catch((cause) =>
                Effect.sync(() =>
                    failedHints.set(definition.name, {
                        at: Date.now(),
                        error: classifyFoundryFailure("foundry.loadSubset", cause),
                    })
                ).pipe(
                    Effect.andThen(
                        Effect.logWarning(
                            `Foundry didn't say which ${definition.name} struct fields are Selectable, so comparisons on its string struct fields stay local for now.`
                        )
                    ),
                    Effect.as(unhinted)
                )
            )
        );
    };
    // Once per object type and property: a list can ask for many such pages.
    const skippedCursors = new Set<string>();
    const warnSkippedCursor = (
        window: WindowPlan,
        definition: ObjectTypeDef,
        properties: WindowProperties
    ) => {
        const reason = inexactCursor(window, definition, properties, window.after);
        const warning = `A page of ${definition.name}: ${reason}`;
        if (!reason || skippedCursors.has(warning)) return Effect.void;
        skippedCursors.add(warning);
        return Effect.logWarning(warning);
    };
    return makeOntologyBackend({
        ir: options.ir,
        context: options.context,
        name: "foundry",
        sourceId: `foundry:${options.client.baseUrl}:${options.client.ontologyRid}`,
        // Actions are applied with their request ID as Foundry's idempotency key.
        supportsIdempotency: true,
        readLimits: limits,
        streamFunction: options.streamFunction,
        executeFunction: (
            ...call: [
                name: string,
                parameters: Record<string, unknown>,
                attachmentUploads?: readonly AttachmentUpload[],
            ]
        ) =>
            options.executeFunction
                ? options.executeFunction(...call)
                : Effect.fail(
                      new BackendError({
                          operation: "executeFunction",
                          kind: "NotImplemented",
                          message: "No Foundry function implementation.",
                          retryable: false,
                      })
                  ),
        attachments: options.attachments,
        encrypted: options.encrypted,
        group: Effect.fn("Foundry.aggregateSubset")(function* (subset: AggregateSubset) {
            const name = subset.from.source.objectType;
            yield* Effect.annotateCurrentSpan("objectType", name);
            const definition = options.ir.objectTypes.find((type) => type.name === name);
            if (!definition || name === options.users?.objectType)
                return yield* new BackendError({
                    operation: "foundry.aggregateSubset",
                    kind: "NotImplemented",
                    message: "This object type cannot be aggregated in Foundry.",
                    retryable: false,
                });
            // Groupings and measures work without hints; only filters can need them.
            const structs = yield* structsOf(
                definition,
                subset.where,
                subset.measures.map(
                    (measure) => (measure.expression as { value?: { where?: unknown } }).value?.where
                )
            );
            return yield* Effect.tryPromise({
                try: (signal) =>
                    aggregateFoundryObjects(
                        {
                            client: options.client,
                            ir: options.ir,
                            definition,
                            decodeValue: options.decodeValue ?? ((_type, value) => value),
                            signal,
                            structFields: structs,
                        },
                        subset
                    ),
                catch: (cause) =>
                    cause instanceof FoundryAggregateUnsupported
                        ? new BackendError({
                              operation: "foundry.aggregateSubset",
                              kind: "NotImplemented",
                              message: cause.message,
                              retryable: false,
                          })
                        : classifyFoundryFailure("foundry.aggregateSubset", cause),
            });
        }),
        scan: Effect.fn("foundry.scan")(function* (
            request: import("@party-stack/ontology-spec/query/ir").ObjectSubset,
            select?: readonly string[],
            allowance?: Parameters<Scan>[2]
        ) {
            const subset = yield* compileObjectSubset(options.ir, request, options.context);
            yield* Effect.annotateCurrentSpan("objectType", subset.objectType);
            yield* Schema.decodeUnknownEffect(QuerySchema)(subset.query ?? {}).pipe(
                Effect.mapError(
                    (cause) =>
                        new BackendError({
                            operation: "foundry.loadSubset",
                            kind: "InvalidRequest",
                            message: "Invalid subset query.",
                            retryable: false,
                            cause: Redacted.make(cause),
                        })
                )
            );
            const query = subset.query ?? {};
            // No rows asked for: no request, whatever the filter and sort. Without limits, reads
            // go as they did before them.
            if (query.limit === 0) return { rows: [], complete: true, fetchedRows: 0 };
            const definition = options.ir.objectTypes.find((type) => type.name === subset.objectType);
            const predicate = query.where;
            // The rows this read asks for: its window, or without a limit the primary keys it
            // names. It may fetch up to its budget.
            const named = definition ? namedRows(predicate, definition.primaryKey) : Infinity;
            const asked = query.limit === undefined ? named : (query.offset ?? 0) + query.limit;
            const budget = allowance?.maxRows ?? readBudget(limits, asked);
            const exceeded = (reason: string) =>
                readLimitExceeded({
                    operation: "foundry.loadSubset",
                    subject: `This read of ${subset.objectType}`,
                    budget,
                    limits: allowance?.limits ?? limits,
                    reason,
                });
            if (subset.objectType === options.users?.objectType) {
                const snapshot = yield* Effect.tryPromise({
                    try: (signal) =>
                        options.users!.loadSubset(
                            query,
                            signal,
                            budget === Infinity ? undefined : { maxRows: budget }
                        ),
                    catch: unavailable,
                });
                if (snapshot.rows.length > budget || (snapshot.fetchedRows ?? 0) > budget)
                    return yield* exceeded(
                        "Foundry searches users only by user ID or a name prefix, and cannot sort or limit them. Filter by user ID, or narrow the prefix."
                    );
                return snapshot;
            }
            if (!definition)
                return yield* new BackendError({
                    operation: "foundry.loadSubset",
                    kind: "InvalidRequest",
                    message: "Unknown Foundry object type.",
                    retryable: false,
                });
            const keys = namedKeys(predicate, definition.primaryKey);
            const arrays = arrayProperties(options.ir, definition);
            const nullFree = nullFreeProperties(options.ir, definition);
            const structs = yield* structsOf(definition, predicate);
            const properties: WindowProperties = { arrays, nullFree, structs };
            const plan = analyzeSubsetFilter(predicate, arrays, nullFree, structs);
            // Local filtering can still fit after a metadata failure. Only surface that failure
            // when a Selectable hint could narrow a read that actually exceeded its budget.
            const failed = failedHints.get(definition.name);
            const overBudget = (reason: string) => {
                if (failed && needsHints(structs, predicate)) {
                    const hinted = structFields(options.ir, definition, new Set(structs.keys()));
                    const pushed = analyzeSubsetFilter(predicate, arrays, nullFree, hinted);
                    if (!equalValues(plan.query, pushed.query)) {
                        // An immediate retry must ask again, even within the usual backoff.
                        if (failedHints.get(definition.name) === failed) failedHints.delete(definition.name);
                        if (failed.error.retryable || failed.error.kind === "Unauthenticated")
                            return failed.error;
                    }
                }
                return exceeded(reason);
            };
            const names = select ? [...select] : definition.properties.map((property) => property.name);
            const decode = (value: Record<string, unknown>) => options.decodeObject(subset.objectType, value);
            // A lookup by key is already bounded by its keys. It is sorted and filtered locally.
            const byKey = budget === Infinity ? keys !== undefined : named <= budget;
            const pushed =
                byKey && keys
                    ? { type: "in" as const, field: definition.primaryKey, value: [...keys] }
                    : plan.query;
            // The shared planner may add one overflow sentinel to an unlimited
            // read. It cannot count as part of the requested window.
            const planned = byKey
                ? "keys"
                : query.limit !== undefined && query.limit > budget
                  ? "unlimited"
                  : planWindow(options.ir, definition, query);
            // Under a budget, a read Foundry cannot answer from a lookup by key (`boundedWindow.ts`).
            const budgeted =
                budget !== Infinity && !byKey
                    ? yield* Effect.tryPromise({
                          try: (signal) =>
                              readWithinBudget(
                                  planned as Exclude<typeof planned, "keys">,
                                  definition,
                                  predicate,
                                  properties,
                                  (page) =>
                                      searchFoundryObjectPage(
                                          options.client,
                                          subset.objectType,
                                          names,
                                          { ...page, signal },
                                          decode
                                      ),
                                  budget,
                                  overBudget
                              ),
                          catch: (cause) => {
                              const unsortable = unsortableProperties(cause);
                              return unsortable === undefined
                                  ? unavailable(cause)
                                  : new BackendError({
                                        operation: "foundry.loadSubset",
                                        kind: "NotImplemented",
                                        retryable: false,
                                        message: `Foundry cannot sort ${subset.objectType} by ${unsortable}. Give it the Sortable render hint in Foundry.`,
                                    });
                          },
                      })
                    : undefined;
            if (budgeted?.unsortable)
                yield* Effect.logWarning(
                    `Foundry cannot sort ${subset.objectType} by ${budgeted.unsortable}, so up to ${budget} rows its filter matches are read and sorted here.`
                );
            // An ordered, limited subset is loaded as only its window (see `orderedWindow.ts`).
            const window = budgeted
                ? "budgeted"
                : typeof planned === "object" && "reason" in planned
                  ? "order"
                  : planned;
            let windowRows = budgeted?.rows;
            let scannedThrough: WindowResult["scannedThrough"];
            let windowOutcome: string = budgeted
                ? budgeted.window
                    ? "bounded"
                    : "scanned"
                : typeof window === "string"
                  ? window
                  : "bounded";
            let requests = budgeted?.requests ?? 0;
            if (typeof window !== "string") {
                yield* warnSkippedCursor(window, definition, properties);
                const result = yield* Effect.tryPromise({
                    try: async (
                        signal
                    ): Promise<WindowResult | { declined: "unsortable"; requests: number }> => {
                        const search: WindowSearch = (request) =>
                            searchFoundryObjects(
                                options.client,
                                subset.objectType,
                                names,
                                {
                                    signal,
                                    where: request.where,
                                    orderBy: request.orderBy,
                                    limit: request.limit,
                                },
                                decode
                            );
                        try {
                            return await loadWindow(window, definition, predicate, properties, search);
                        } catch (cause) {
                            if (foundryErrorName(cause) !== "PropertiesNotSortable") throw cause;
                            return { declined: "unsortable", requests: 1 };
                        }
                    },
                    catch: unavailable,
                });
                requests = result.requests;
                if ("rows" in result) {
                    windowRows = result.rows;
                    scannedThrough = result.scannedThrough;
                    if (scannedThrough) windowOutcome = "looser";
                } else {
                    windowOutcome = result.declined;
                    // Foundry indexes some properties without sorting: the app should not order
                    // a limited list by one. It is loaded in full, as any order Foundry cannot serve.
                    if (result.declined === "unsortable")
                        yield* Effect.logWarning(
                            `Foundry cannot sort ${subset.objectType} by the order this list asks for, so every row its filter matches is loaded.`
                        );
                }
            }
            // The window Foundry sorted and filtered, when it did.
            const bounded = budgeted
                ? budgeted.window
                : typeof window !== "string" && windowRows !== undefined
                  ? window
                  : undefined;
            const values =
                windowRows ??
                (yield* Effect.tryPromise({
                    try: (signal) =>
                        searchFoundryObjects(
                            options.client,
                            subset.objectType,
                            names,
                            {
                                signal,
                                where: pushed,
                                // A lookup by key is bounded by its keys.
                                ...(budget === Infinity ? {} : { limit: named }),
                            },
                            decode
                        ),
                    catch: unavailable,
                }));
            const fetchedRows = budgeted?.fetchedRows ?? values.length;
            yield* Effect.annotateCurrentSpan({
                window: windowOutcome,
                requests: requests + (windowRows ? 0 : 1),
                rows: fetchedRows,
            });
            const rows = yield* Effect.forEach(values, (value) =>
                Schema.decodeUnknownEffect(KeySchema)(value[definition.primaryKey]).pipe(
                    Effect.map((key) => ({ key, value })),
                    Effect.mapError((cause) => invalidResponse("foundry.loadSubset", cause))
                )
            );
            return {
                // The window is the request itself, as a leading prefix from its cursor: its own
                // filter, order and cursor, so that compiling it again gives the subset asked for.
                fulfilledSubset: bounded
                    ? {
                          ...request,
                          page: {
                              limit: bounded.limit,
                              ...(request.page?.after ? { after: request.page.after } : {}),
                          },
                      }
                    : objectSubset(subset.objectType, { where: predicate }),
                fetchedRows,
                pushdown: {
                    source: "Foundry",
                    predicates: plan.predicates.map((predicate) => ({
                        ...predicate,
                        execution:
                            predicate.execution === "adapter" ? ("engine" as const) : predicate.execution,
                    })),
                    sorting: subset.query?.orderBy?.length ? (bounded ? "source" : "engine") : "none",
                    pagination: bounded
                        ? "source"
                        : subset.query?.limit !== undefined ||
                            subset.query?.offset !== undefined ||
                            subset.query?.after
                          ? "engine"
                          : "none",
                    rechecksFilter: Boolean(predicate),
                    native: {
                        language: "json",
                        text: JSON.stringify(pushed ?? { type: "and", value: [] }, null, 2),
                    },
                } satisfies SourceQueryPlan,
                rows,
                complete: true,
                ...(scannedThrough ? { scannedThrough } : {}),
            };
        }),
        applyAction: Effect.fn("Foundry.applyAction")(function* (invocation: ActionRequest) {
            const submitted = yield* options.submitAction(invocation);
            // A retry of a request Foundry already committed. Its edits aren't known, so the
            // receipt names no affected objects and every modeled type is read back.
            if ("alreadyCompleted" in submitted)
                return {
                    operationId: invocation.id,
                    outcome: "committed",
                    ...(submitted.alreadyCompleted.providerOperationId
                        ? { providerOperationId: submitted.alreadyCompleted.providerOperationId }
                        : {}),
                } satisfies ActionReceipt;
            const { result: rawResult, attachmentIdMappings } = submitted;
            const result = yield* Schema.decodeUnknownEffect(ActionResult)(rawResult).pipe(
                Effect.mapError((cause) => invalidResponse("foundry.applyAction", cause))
            );
            return yield* Effect.try({
                try: () => {
                    const targets = new Map<string, Set<string | number> | undefined>();
                    const add = (objectType: string, rawKey?: unknown) => {
                        const definition = options.ir.objectTypes.find((type) => type.name === objectType);
                        if (!definition || objectType === options.users?.objectType) return;
                        const key =
                            rawKey === undefined
                                ? undefined
                                : options.decodeObject(objectType, { [definition.primaryKey]: rawKey })[
                                      definition.primaryKey
                                  ];
                        if (rawKey === undefined) targets.set(objectType, undefined);
                        else if (!Schema.is(KeySchema)(key)) throw new Error("Invalid edit identity.");
                        else if (!targets.has(objectType) || targets.get(objectType))
                            targets.set(objectType, new Set([...(targets.get(objectType) ?? []), key]));
                    };
                    // Edits are always requested, so a response without them made none (an
                    // action with no logic): nothing to read back. Unrelated changes still reach
                    // readers through their watches and refreshes.
                    if (!result.edits) {
                        /* nothing changed */
                    } else if (result.edits.type === "largeScaleEdits")
                        for (const type of result.edits.editedObjectTypes) add(type);
                    else
                        for (const edit of result.edits.edits) {
                            if ("aSideObject" in edit) {
                                add(edit.aSideObject.objectType, edit.aSideObject.primaryKey);
                                add(edit.bSideObject.objectType, edit.bSideObject.primaryKey);
                            } else add(edit.objectType, edit.primaryKey);
                        }
                    return {
                        operationId: invocation.id,
                        outcome: "committed",
                        providerOperationId: result.operationId,
                        affected: [...targets].map(([objectType, keys]) => ({
                            objectType,
                            ...(keys ? { keys: [...keys] } : {}),
                        })),
                        attachmentIdMappings: attachmentIdMappings.length ? attachmentIdMappings : undefined,
                    } satisfies ActionReceipt;
                },
                catch: (cause) => invalidResponse("foundry.applyAction", cause),
            });
        }),
        // Admin users have no ontology websocket feed; the Replica owns this polling lifetime.
        refresh: (subset: ObjectSubset) =>
            subset.from.source.objectType === options.users?.objectType
                ? { pollIntervalMs: 60_000 }
                : undefined,
        supports: (document) => {
            const root = document.select[0];
            if (document.select.length === 1 && root?.kind === "sub" && root.value.query.groupBy)
                return { execute: "exact", watch: "unsupported" };
            const request = objectRead(document)?.subset;
            return {
                // Translation may narrow a pattern to a token prefix. The
                // shared reader rechecks matches and requests continuation pages.
                execute: !request ? "unsupported" : request.where ? "inexact" : "exact",
                candidatePaging: "cursor",
                watch:
                    watcher &&
                    request &&
                    request.from.source.objectType !== options.users?.objectType &&
                    !request.page &&
                    !request.orderBy?.length
                        ? "exact"
                        : "unsupported",
            };
        },
        watch: watcher
            ? watchObjects((request: ObjectSubset) =>
                  request.from.source.objectType === options.users?.objectType
                      ? undefined
                      : Effect.gen(function* () {
                            const subset = yield* compileObjectSubset(options.ir, request, options.context);
                            const definition = options.ir.objectTypes.find(
                                (type) => type.name === subset.objectType
                            )!;
                            // Struct-field filters aren't sent to subscriptions: Foundry's subscription
                            // service hasn't been checked with them, and a watch whose filter matched
                            // nothing would go quiet without an error. The broader watch is rechecked
                            // locally.
                            const filter = subsetFilter(
                                subset.query?.where,
                                arrayProperties(options.ir, definition),
                                nullFreeProperties(options.ir, definition)
                            );
                            return yield* acquireWatch(
                                watcher.subscribe(
                                    filter
                                        ? {
                                              type: "filter",
                                              objectSet: { type: "base", objectType: subset.objectType },
                                              where: filter,
                                          }
                                        : { type: "base", objectType: subset.objectType }
                                ),
                                (updates) =>
                                    foundryWatchChanges(
                                        updates,
                                        subset.objectType,
                                        definition.primaryKey,
                                        options.decodeObject
                                    )
                            );
                        })
              )
            : undefined,
    });
});
