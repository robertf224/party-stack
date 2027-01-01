import { readObjects, BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import {
    executeQuery,
    liveQuery,
    liveQueryHandler,
    queryObjectTypes,
} from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Table, eq, field } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Queue, Scope, Stream } from "effect";
import { Schema } from "effect";
import { makeQueryPin } from "./pins.js";
import {
    pendingActionCommand,
    type pendingActionRecord,
    pinDefinitionKey,
    pinRecordKey,
    pinMutators,
    pinOntology,
    PinRecordSchema,
    REPLICA_STATUS_ID,
    REPLICA_USAGE_QUERY,
    systemOntology,
} from "./systemOntology.js";
import type { PinState } from "./pins.js";
import type { ReplicaUsage } from "./status.js";
import type { PinRecord, PinUpdate, PinWrite, ReplicaStatusRecord } from "./systemOntology.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

export interface ReplicaPins {
    readonly backend: Effect.Effect<OntologyBackendService, BackendError>;
    readonly list: Effect.Effect<readonly PinRecord[], BackendError>;
    readonly changes: Stream.Stream<readonly PinRecord[], BackendError>;
    readonly set: (pin: PinWrite) => Effect.Effect<void, BackendError>;
    readonly remove: (id: string) => Effect.Effect<void, BackendError>;
    readonly update: (change: PinUpdate) => Effect.Effect<void, BackendError>;
    readonly clear: (name: string) => Effect.Effect<void, BackendError>;
}

/** An ordinary owned ontology for durable intent/status: the replica's system ontology (its
 * downloads, and its own status row). The reconciler alone acquires graph demand; writes use the
 * normal action/receipt/journal path. */
export const makeSystemControl = Effect.fn("Replica.systemControl")(function* (
    options: Parameters<typeof makeQueryPin>[0] & {
        /** The replica's usage, measured when the system ontology's function is called. */
        readonly usage: Effect.Effect<ReplicaUsage, BackendError>;
        readonly controls: () => Pick<import("./service.js").ReplicaOutbox, "edit" | "remove" | "retry">;
    }
) {
    const { tables } = options;
    const state = Table.make<PinState>({ name: JSON.stringify(["replica", options.namespace, "query-pin"]) });
    const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        work.pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pins", cause)));
    // A field rename changes a pin's public digest. Keep graph and byte roots on
    // their stable physical key, even when a different pin later uses that digest.
    const lookup = Effect.fnUntraced(function* (recordId: string) {
        const direct = yield* boundary(tables.get(state, recordId));
        if (direct && (direct.recordId ?? recordId) === recordId) return { key: recordId, previous: direct };
        const [remapped] = yield* boundary(
            tables.query(state, { where: eq(field("recordId"), recordId), limit: 1 })
        );
        return {
            key: remapped ? String(remapped.key) : direct ? crypto.randomUUID() : recordId,
            previous: remapped?.value,
        };
    });
    const backend = yield* makeOwnedBackend({
        ir: systemOntology,
        namespace: JSON.stringify(["replica", options.namespace, "system-control"]),
        mutators: {
            updatePins: (tx, invocation) =>
                pinMutators.updatePins(
                    {
                        ...tx,
                        query: (query, settings) =>
                            executeQuery(query, { reader: { ...tx, ir: systemOntology }, ...settings }).pipe(
                                Effect.map((result) => result.value)
                            ),
                        put: (type, value) =>
                            Effect.gen(function* () {
                                const record =
                                    yield* Schema.decodeUnknownEffect(PinRecordSchema)(value).pipe(boundary);
                                // Validate against the managed ontology before accepting intent.
                                // This is schema/input validation, never an upstream read.
                                yield* executeQuery(record.query, {
                                    reader: { ir: options.ir, loadSubset: () => Effect.succeed([]) },
                                    inputs: record.inputs,
                                    context: options.context,
                                    mode: "pin",
                                });
                                const { key, previous } = yield* lookup(record.id);
                                yield* tx.put(type, value);
                                yield* boundary(
                                    tables.put(state, key, {
                                        recordId: record.id,
                                        desired: {
                                            query: record.query,
                                            inputs: record.inputs,
                                            attachments: record.attachments,
                                            generation: record.generation,
                                        },
                                        installed: previous?.installed,
                                    })
                                );
                            }),
                        delete: (type, id) =>
                            Effect.gen(function* () {
                                const { key, previous } = yield* lookup(String(id));
                                yield* tx.delete(type, id);
                                if (previous)
                                    yield* boundary(
                                        tables.put(state, key, {
                                            ...previous,
                                            removed: true,
                                            desired: { ...previous.desired, generation: invocation.id },
                                        })
                                    );
                            }),
                    },
                    invocation
                ),
        },
    });
    // Downloads saved before the system ontology lived under the pin-only ontology: move them.
    const legacyNamespace = JSON.stringify(["replica", options.namespace, "pin-control"]);
    const legacyRows = Table.make<unknown>({
        name: JSON.stringify(["ontology", legacyNamespace, "object", "Pin"]),
    });
    if ((yield* boundary(tables.keys(legacyRows))).length) {
        yield* Effect.scoped(
            Effect.gen(function* () {
                const legacy = yield* makeOwnedBackend({
                    ir: pinOntology,
                    namespace: legacyNamespace,
                    mutators: {},
                });
                const { rows } = yield* readObjects(legacy, objectSubset("Pin"));
                yield* backend.storage.transaction((tx) =>
                    Effect.forEach(
                        rows,
                        (row) =>
                            Effect.flatMap(tx.get("Pin", String(row.key)), (existing) =>
                                existing ? Effect.void : tx.put("Pin", row.value as never)
                            ),
                        { discard: true }
                    )
                );
                yield* legacy.storage.transaction((tx) =>
                    Effect.forEach(rows, (row) => tx.delete("Pin", String(row.key)), { discard: true })
                );
            })
        );
    }
    // The startup transaction has migrated local intent. Reconcile its public
    // projection through ordinary journaled writes. A crash before this commit
    // leaves the marker for the next open. Read every source before deleting
    // anything, so two renamed columns can swap their public digests.
    yield* boundary(tables.ensureIndex(state, { name: "recordId", field: field("recordId") }));
    if (
        (yield* boundary(tables.query(state, { where: eq(field("publishMigration"), true), limit: 1 })))
            .length
    )
        yield* backend.storage.transaction((tx) =>
            Effect.gen(function* () {
                const changes = [];
                for (const { key, value } of yield* boundary(tables.query(state))) {
                    if (!value.publishMigration) continue;
                    const previous = value.recordId ?? String(key);
                    const row = yield* tx.get("Pin", previous);
                    if (!row)
                        return yield* new BackendError({
                            kind: "SchemaMismatch",
                            operation: "replica.pins",
                            retryable: false,
                            message: "Missing pin inventory during migration.",
                        });
                    const record = yield* boundary(Schema.decodeUnknownEffect(PinRecordSchema)(row));
                    const next = { ...record, query: value.desired.query };
                    const id = pinRecordKey(next);
                    changes.push({
                        key,
                        previous,
                        value,
                        record: {
                            ...next,
                            id,
                            definition: pinDefinitionKey(next),
                            ready: false,
                            error: value.error,
                        },
                    });
                }
                for (const change of changes)
                    if (change.previous !== change.record.id) yield* tx.delete("Pin", change.previous);
                const published = new Set<string>();
                for (const { key, value, record } of changes) {
                    // Normalization can make equivalent documents identical. Release
                    // duplicate roots through the usual resumable cancellation path.
                    const removed = published.has(record.id);
                    if (!removed) yield* tx.put("Pin", record);
                    published.add(record.id);
                    yield* boundary(
                        tables.put(state, key, {
                            ...value,
                            recordId: removed ? String(key) : record.id,
                            publishMigration: undefined,
                            ...(removed && { removed: true }),
                        })
                    );
                }
            })
        );
    const owner = yield* Effect.scope;
    const queue = yield* Queue.sliding<void>(1);
    yield* Effect.addFinalizer(() => Queue.shutdown(queue));
    const jobs = new Map<
        string,
        {
            readonly scope: Scope.Closeable;
            readonly pin: Effect.Success<ReturnType<typeof makeQueryPin>>;
            generation: string;
        }
    >();
    const wake = Queue.offer(queue, undefined).pipe(Effect.asVoid);
    const report = (id: string) =>
        backend.storage
            .transaction((tx) =>
                Effect.gen(function* () {
                    const current = yield* boundary(tables.get(state, id));
                    const row = yield* tx.get("Pin", current?.recordId ?? id);
                    if (!row || !current || current.removed || row.generation !== current.desired.generation)
                        return;
                    const ready =
                        current.desired.generation === current.installed?.generation && !current.error;
                    if (row.ready === ready && equalValues(row.error, current.error)) return;
                    yield* tx.put("Pin", { ...row, ready, error: current.error });
                })
            )
            .pipe(Effect.andThen(wake));
    const reconcile = Effect.fn("Replica.pins.reconcile")(function* () {
        const desired = (yield* boundary(tables.query(state))).filter((row) => row.key !== "head");
        const present = new Set(desired.map((row) => String(row.key)));
        for (const [id, job] of jobs) {
            if (present.has(id)) continue;
            jobs.delete(id);
            yield* Scope.close(job.scope, Exit.void);
        }
        for (const row of desired) {
            const id = String(row.key);
            const generation = row.value.desired.generation;
            let job = jobs.get(id);
            if (!job) {
                const scope = yield* Scope.fork(owner);
                const pin = yield* Scope.provide(
                    makeQueryPin({ ...options, id, onStatusChanged: report(id) }),
                    scope
                );
                job = { scope, pin, generation };
                jobs.set(id, job);
                if (!options.live) yield* pin.refresh;
            } else if (job.generation !== generation) {
                job.generation = generation;
                yield* job.pin.scheduleRefresh();
            }
        }
    });
    // Subscribe before the initial inventory read. The normal owned journal is
    // the sole notification source for commands, including remote tab writes.
    const changes = yield* backend.changes!.watch!;
    if (options.live) {
        yield* Stream.runForEach(changes, () => wake).pipe(Effect.forkScoped);
        yield* Effect.forever(
            Queue.take(queue).pipe(
                Effect.andThen(reconcile),
                Effect.catch((error) => Effect.logError("Pin inventory reconciliation failed", error))
            )
        ).pipe(Effect.forkScoped);
        yield* wake;
    } else yield* reconcile();
    const update = (change: PinUpdate) =>
        backend
            .applyAction({
                id: crypto.randomUUID(),
                name: "updatePins",
                parameters: { change },
            })
            .pipe(Effect.andThen(options.live ? Effect.void : reconcile()), Effect.asVoid);
    const list = readObjects(backend, objectSubset("Pin")).pipe(
        Effect.flatMap((snapshot) =>
            Effect.forEach(snapshot.rows, (row) =>
                Schema.decodeUnknownEffect(PinRecordSchema)(row.value).pipe(boundary)
            )
        )
    );
    // The system ontology as served. Usage measures the replica's own storage, so it answers
    // outside this backend's read transaction rather than nested in it. Unset values are left
    // out, as the function's return type describes them.
    const served: OntologyBackendService = {
        ...backend,
        // A subscribed inventory also needs inherited actions. A status or
        // pin reader must never implicitly subscribe to the parent's outbox.
        liveQuery: liveQueryHandler(
            (document, settings) =>
                queryObjectTypes(systemOntology, document)?.includes("PendingAction")
                    ? Stream.unwrap(
                          options.engine
                              .retainActions()
                              .pipe(Effect.as(liveQuery(backend, systemOntology, document, settings)))
                      )
                    : backend.liveQuery?.(document, settings),
            {
                acknowledge: backend.liveQuery?.acknowledge ?? {},
                open: (document, settings) =>
                    Effect.gen(function* () {
                        const delivery = yield* backend.liveQuery!(document, settings);
                        if (queryObjectTypes(systemOntology, document)?.includes("PendingAction"))
                            yield* options.engine.retainActions();
                        return delivery;
                    }),
            }
        ),
        // Dispatch directly to the owner, never queue a command behind the action it must unblock.
        // The owned pin journal deduplicates pin writes only. Control commands have no keyed receipt.
        supportsIdempotency: false,
        actionCapabilities: systemOntology.actionTypes.map(({ name }) => ({
            name,
            supportsIdempotency: name === "updatePins",
            validate: name === "updatePins",
            resolveParameters: false,
        })),
        applyAction: (request) =>
            Effect.gen(function* () {
                const control = yield* pendingActionCommand(request);
                if (!control) return yield* backend.applyAction(request);
                const outbox = options.controls();
                if (control.command === "edit") yield* outbox.edit(control.id, control.invocation!);
                else yield* outbox[control.command](control.id);
                return {
                    operationId: request.id,
                    outcome: "committed" as const,
                    affected: [{ objectType: "PendingAction", keys: [control.id] }],
                };
            }),
        executeFunction: (...call) =>
            call[0] === REPLICA_USAGE_QUERY
                ? Effect.map(options.usage, (usage) => JSON.parse(JSON.stringify(usage)) as unknown)
                : backend.executeFunction(...call),
    };
    const pins: ReplicaPins = {
        backend: Effect.succeed(served),
        list,
        changes: Stream.unwrap(
            Effect.map(backend.changes!.watch!, (events) =>
                Stream.concat(Stream.make(undefined), events).pipe(Stream.mapEffect(() => list))
            )
        ),
        update,
        set: (pin) => update({ set: [pin] }),
        remove: (id) => update({ remove: [id] }),
        clear: (name) => update({ clearName: name }),
    };
    // The row as last saved or found. Only this function writes it, and the status is recomputed
    // on every change of the replica, so an unchanged record skips storage altogether.
    let saved: ReplicaStatusRecord | undefined;
    type Pending = ReturnType<typeof pendingActionRecord>;
    let savedPending: readonly Pending[] | undefined;
    const writeStatus = (record: ReplicaStatusRecord, pending: readonly Pending[]) =>
        Effect.suspend(() =>
            saved && equalValues(saved, record) && equalValues(savedPending, pending)
                ? Effect.void
                : backend.storage
                      .transaction((tx) =>
                          Effect.gen(function* () {
                              const current = yield* tx.get("Replica", REPLICA_STATUS_ID);
                              if (!current || !equalValues(current, record))
                                  yield* tx.put("Replica", record as never);
                              if (equalValues(savedPending, pending)) return;
                              // Compare with storage on first observation, including after a restart.
                              const entries = new Map(pending.map((row) => [row.id, row]));
                              for (const { key, value } of yield* tx.loadSubset("PendingAction")) {
                                  const next = entries.get(String(key));
                                  if (!next) yield* tx.delete("PendingAction", key);
                                  else if (equalValues(next, value)) entries.delete(next.id);
                              }
                              for (const row of entries.values()) yield* tx.put("PendingAction", row);
                          })
                      )
                      .pipe(
                          Effect.tap(() =>
                              Effect.sync(() => {
                                  saved = record;
                                  savedPending = pending;
                              })
                          )
                      )
        );
    return {
        ...pins,
        writeStatus,
        refresh: Effect.gen(function* () {
            yield* reconcile();
            for (const job of jobs.values()) yield* job.pin.refresh;
        }),
    };
});
