import { makeObjectSetWatcher } from "@party-stack/foundry-client/object-set-watcher";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { BackendError } from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { QuerySchema } from "@party-stack/ontology-storage";
import { fieldValues } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, Queue, Schema, Stream, Redacted } from "effect";
import {
    inexactCursor,
    inexactWindow,
    loadBoundedWindow,
    maxBoundedRows,
    unboundedRead,
    unsortableRead,
} from "./boundedWindow.js";
import { aggregateFoundryObjects, FoundryAggregateUnsupported } from "./foundryAggregate.js";
import { classifyFoundryFailure, foundryErrorName } from "./foundryErrors.js";
import { searchFoundryObjectPage, searchFoundryObjects } from "./foundryObjectSearch.js";
import { loadWindow, planWindow } from "./orderedWindow.js";
import { loadSelectableStructFields, needsHints, structFields } from "./structFields.js";
import { analyzeSubsetFilter, arrayProperties, nullFreeProperties, subsetFilter } from "./subsetFilter.js";
import type { WindowPlan, WindowProperties, WindowResult, WindowSearch } from "./orderedWindow.js";
import type { StructFields } from "./structFields.js";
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
import type { BackendSnapshot } from "@party-stack/ontology-backend";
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
/** The most rows a filter can match because it, or one condition of its `and`, names their
 * primary keys; Infinity when it does not. Foundry is always sent that condition. */
const namedRows = (filter: Filter | undefined, primaryKey: string): number =>
    filter?.kind === "and"
        ? Math.min(
              Infinity,
              ...filter.value.expressions.map((child) => namedRows(child as Filter, primaryKey))
          )
        : (namedKeys(filter, primaryKey)?.length ?? Infinity);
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
    /** Fail limited object reads that could fetch more than offset + limit rows. */
    requireBoundedWindows?: boolean;
    users?: {
        objectType: string;
        maxRows?: (query: Query) => number | undefined;
        loadSubset: (query: Query, signal: AbortSignal) => Promise<BackendSnapshot>;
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
    executeFunction?: (
        name: string,
        parameters: Record<string, unknown>
    ) => Effect.Effect<unknown, BackendError>;
    attachments?: OntologyBackendService["attachments"];
    encrypted?: OntologyBackendService["encrypted"];
    decodeObject: (objectType: string, value: Record<string, unknown>) => Record<string, unknown>;
    /** Decodes one Foundry property value, for aggregate group keys and MIN/MAX results. */
    decodeValue?: (type: TypeDef, value: unknown) => unknown;
}) {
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
    const failedAt = new Map<string, number>();
    const lookupSelectable = (definition: ObjectTypeDef) =>
        Effect.tryPromise({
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
            Effect.tap((names) => Effect.sync(() => selectable.set(definition.name, names))),
            Effect.map((names) => structFields(options.ir, definition, names))
        );
    /**
     * The struct fields a bounded window's filter is translated with, or why it cannot be exact.
     * Hints are asked for only when they decide that, whatever an earlier lookup did: without an
     * answer the read cannot go ahead, so a lookup that fails for now fails the read for now, and
     * the next attempt asks again.
     */
    const boundedStructs = Effect.fnUntraced(function* (
        definition: ObjectTypeDef,
        inexact: (structs: StructFields) => string | undefined
    ) {
        const known = selectable.get(definition.name);
        let structs = structFields(options.ir, definition, known);
        let reason = inexact(structs);
        if (!reason) return structs;
        // What is inexact even if every field had its hint is not for a hint to fix.
        const unrelated = inexact(structFields(options.ir, definition, new Set(structs.keys())));
        if (unrelated) return yield* unboundedRead(definition.name, unrelated);
        if (!known) {
            structs = yield* lookupSelectable(definition).pipe(
                Effect.mapError((cause) => {
                    const error = classifyFoundryFailure("foundry.loadSubset", cause);
                    if (error.kind === "Unauthenticated") return error;
                    const unanswered = `Foundry did not say which ${definition.name} struct fields are Selectable, which decides whether it can apply this filter exactly.`;
                    return error.retryable
                        ? new BackendError({
                              operation: error.operation,
                              kind: error.kind,
                              retryable: true,
                              retryAfterMs: error.retryAfterMs,
                              message: `${unanswered} Try again.`,
                              cause: error.cause,
                          })
                        : unboundedRead(definition.name, unanswered);
                })
            );
            reason = inexact(structs);
        }
        if (reason) return yield* unboundedRead(definition.name, reason);
        return structs;
    });
    // Once per object type and property: a list can ask for many such pages.
    const skippedCursors = new Set<string>();
    const warnSkippedCursor = (
        window: WindowPlan,
        definition: ObjectTypeDef,
        properties: WindowProperties
    ) => {
        const reason = inexactCursor(window, definition, properties, window.after);
        const warning = `A page of ${definition.name} reads the rows before its cursor again. ${reason}`;
        if (!reason || skippedCursors.has(warning)) return Effect.void;
        skippedCursors.add(warning);
        return Effect.logWarning(warning);
    };
    const structsOf = (definition: ObjectTypeDef, ...filters: unknown[]) => {
        const known = selectable.get(definition.name);
        const unhinted = structFields(options.ir, definition, known);
        const failed = failedAt.get(definition.name);
        if (
            known ||
            !needsHints(unhinted, ...filters) ||
            (failed !== undefined && Date.now() - failed < selectableRetryMs)
        )
            return Effect.succeed(unhinted);
        return lookupSelectable(definition).pipe(
            Effect.catch(() =>
                Effect.sync(() => failedAt.set(definition.name, Date.now())).pipe(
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
    return makeOntologyBackend({
        ir: options.ir,
        context: options.context,
        name: "foundry",
        sourceId: `foundry:${options.client.baseUrl}:${options.client.ontologyRid}`,
        // Actions are applied with their request ID as Foundry's idempotency key.
        supportsIdempotency: true,
        ...(options.requireBoundedWindows ? { requireBoundedWindows: true } : {}),
        executeFunction: (name: string, parameters: Record<string, unknown>) =>
            options.executeFunction
                ? options.executeFunction(name, parameters)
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
        aggregateSubset: Effect.fn("Foundry.aggregateSubset")(function* (subset: AggregateSubset) {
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
        loadSubset: Effect.fn("Foundry.loadSubset")(function* (request: ObjectSubset) {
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
            // The rows this read may fetch in all, when it has a limit and may not exceed it.
            const bound =
                options.requireBoundedWindows && subset.query?.limit !== undefined
                    ? (subset.query.offset ?? 0) + subset.query.limit
                    : undefined;
            if (bound !== undefined && subset.query?.limit === 0)
                return { rows: [], complete: true, fetchedRows: 0 };
            if (subset.objectType === options.users?.objectType) {
                if (bound !== undefined) {
                    const most = options.users.maxRows?.(subset.query ?? {});
                    if (most === undefined)
                        return yield* unboundedRead(
                            subset.objectType,
                            "Foundry's user list and search take no limit. Filter by user ID, or remove the limit."
                        );
                    if (!Number.isSafeInteger(most) || most < 0)
                        return yield* unboundedRead(
                            subset.objectType,
                            "The users integration must report a nonnegative integer from maxRows."
                        );
                    if (most > bound)
                        return yield* unboundedRead(
                            subset.objectType,
                            `It names ${most} user IDs for ${bound} rows, and Foundry cannot sort users. Raise the limit to the number of IDs.`
                        );
                }
                return yield* Effect.tryPromise({
                    try: (signal) => options.users!.loadSubset(subset.query ?? {}, signal),
                    catch: unavailable,
                });
            }
            const definition = options.ir.objectTypes.find((type) => type.name === subset.objectType);
            if (!definition)
                return yield* new BackendError({
                    operation: "foundry.loadSubset",
                    kind: "InvalidRequest",
                    message: "Unknown Foundry object type.",
                    retryable: false,
                });
            const predicate = subset.query?.where;
            const keys = namedKeys(predicate, definition.primaryKey);
            // A lookup by key is already bounded by its keys. With a bound, it can be ordered and
            // filtered locally only if all of its distinct keys fit.
            const named =
                bound === undefined
                    ? Infinity
                    : (keys?.length ?? namedRows(predicate, definition.primaryKey));
            const byKey = bound === undefined ? keys !== undefined : named <= bound;
            const arrays = arrayProperties(options.ir, definition);
            const nullFree = nullFreeProperties(options.ir, definition);
            // An ordered, limited subset is loaded as only its window (see `orderedWindow.ts`).
            const planned = byKey ? "keys" : planWindow(options.ir, definition, subset.query);
            const window = typeof planned === "object" && "reason" in planned ? "order" : planned;
            if (bound !== undefined && typeof planned === "object") {
                if ("reason" in planned) return yield* unboundedRead(subset.objectType, planned.reason);
                if (bound > maxBoundedRows)
                    return yield* unboundedRead(
                        subset.objectType,
                        `It asks for ${bound} rows, spare rows for edits included, and one Foundry page holds ${maxBoundedRows}. Lower the limit, or read pages with a cursor.`
                    );
            }
            const structs =
                bound !== undefined && typeof window === "object"
                    ? yield* boundedStructs(definition, (structs) =>
                          inexactWindow(window, definition, predicate, { arrays, nullFree, structs })
                      )
                    : yield* structsOf(definition, predicate);
            const plan = analyzeSubsetFilter(predicate, arrays, nullFree, structs);
            const pushed =
                byKey && keys
                    ? { type: "in" as const, field: definition.primaryKey, value: [...keys] }
                    : plan.query;
            const properties = definition.properties.map((property) => property.name);
            const decode = (value: Record<string, unknown>) => options.decodeObject(subset.objectType, value);
            let windowRows: readonly Record<string, unknown>[] | undefined;
            let scannedThrough: WindowResult["scannedThrough"];
            let windowOutcome: string = typeof window === "string" ? window : "bounded";
            let requests = 0;
            if (typeof window !== "string" && bound !== undefined) {
                const result = yield* Effect.tryPromise({
                    try: (signal) =>
                        loadBoundedWindow(
                            window,
                            definition,
                            predicate,
                            { arrays, nullFree, structs },
                            (page) =>
                                searchFoundryObjectPage(
                                    options.client,
                                    subset.objectType,
                                    properties,
                                    { ...page, signal },
                                    decode
                                )
                        ),
                    // Never retried without the sort: that would read every matching row.
                    catch: (cause) => unsortableRead(subset.objectType, cause) ?? unavailable(cause),
                });
                requests = result.requests;
                windowRows = result.rows;
            } else if (typeof window !== "string") {
                yield* warnSkippedCursor(window, definition, { arrays, nullFree, structs });
                const result = yield* Effect.tryPromise({
                    try: async (
                        signal
                    ): Promise<WindowResult | { declined: "unsortable"; requests: number }> => {
                        const search: WindowSearch = (request) =>
                            searchFoundryObjects(
                                options.client,
                                subset.objectType,
                                properties,
                                {
                                    signal,
                                    where: request.where,
                                    orderBy: request.orderBy,
                                    limit: request.limit,
                                },
                                decode
                            );
                        try {
                            return await loadWindow(
                                window,
                                definition,
                                predicate,
                                { arrays, nullFree, structs },
                                search
                            );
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
            const bounded = typeof window !== "string" && windowRows !== undefined ? window : undefined;
            const values =
                windowRows ??
                (yield* Effect.tryPromise({
                    try: (signal) =>
                        searchFoundryObjects(
                            options.client,
                            subset.objectType,
                            properties,
                            {
                                signal,
                                where: pushed,
                                ...(bound === undefined ? {} : { limit: named }),
                            },
                            decode
                        ),
                    catch: unavailable,
                }));
            yield* Effect.annotateCurrentSpan({
                window: windowOutcome,
                requests: requests + (windowRows ? 0 : 1),
                rows: values.length,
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
                fetchedRows: values.length,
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
        watchSubset: watcher
            ? (request: ObjectSubset) =>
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
            : undefined,
    });
});
