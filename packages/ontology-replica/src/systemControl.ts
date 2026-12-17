import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { o } from "@party-stack/ontology-spec";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { storageModelSignature } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Queue, Scope, Stream } from "effect";
import { Schema } from "effect";
import { makePinObservers } from "./pinObservers.js";
import { installedFilesTable, makeQueryPin } from "./pins.js";
import {
    pinMutators,
    pinOntology,
    PinRecordSchema,
    REPLICA_STATUS_ID,
    REPLICA_USAGE_QUERY,
    supersededPins,
    systemOntology,
} from "./systemOntology.js";
import type { PinObserver } from "./pinObservers.js";
import type { PinState } from "./pins.js";
import type { ReplicaUsage } from "./status.js";
import type { PinRecord, PinUpdate, PinWrite, ReplicaStatusRecord } from "./systemOntology.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

export interface ReplicaPins {
    readonly backend: Effect.Effect<OntologyBackendService, BackendError>;
    readonly list: Effect.Effect<readonly PinRecord[], BackendError>;
    readonly changes: Stream.Stream<readonly PinRecord[], BackendError>;
    readonly set: (pin: PinWrite) => Effect.Effect<void, BackendError>;
    readonly remove: (id: string) => Effect.Effect<void, BackendError>;
    readonly update: (change: PinUpdate) => Effect.Effect<void, BackendError>;
    readonly clear: (name: string) => Effect.Effect<void, BackendError>;
    /** Observe one download, by its ID, until the scope closes. Its callbacks run in this
     * process, which owns the download's files. Observing neither requests nor keeps it. */
    readonly observe: (id: string, observer: PinObserver) => Effect.Effect<void, BackendError, Scope.Scope>;
}

/** Earlier releases stored downloads without versions or progress. */
const beforeVersions = (ir: OntologyIR): OntologyIR => ({
    ...ir,
    objectTypes: ir.objectTypes.map((type) =>
        type.name === "Pin"
            ? {
                  ...type,
                  properties: type.properties.filter(
                      (property) => property.name !== "version" && property.name !== "progress"
                  ),
              }
            : type
    ),
});
/** An earlier build stored versions as 32-bit integers, all exactly representable as doubles. */
const intVersions: OntologyIR = {
    ...systemOntology,
    objectTypes: systemOntology.objectTypes.map((type) =>
        type.name === "Pin"
            ? {
                  ...type,
                  properties: type.properties.map((property) =>
                      property.name === "version"
                          ? { ...property, type: o.optional({ type: o.integer({}) }) }
                          : property
                  ),
              }
            : type
    ),
};
/** Replace only known compatible stamps atomically. Never leave a window in which another
 * definition can claim the namespace. */
const openSystemStorage = Effect.fnUntraced(function* (
    options: Omit<Parameters<typeof makeOwnedBackend>[0], "ir">
) {
    const owner = yield* Effect.scope;
    const open = (ir: OntologyIR) =>
        Effect.gen(function* () {
            const scope = yield* Scope.fork(owner);
            return yield* Scope.provide(makeOwnedBackend({ ...options, ir }), scope).pipe(
                Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            );
        });
    return yield* open(systemOntology).pipe(
        Effect.catch((error) =>
            Effect.gen(function* () {
                if (error.kind !== "SchemaMismatch") return yield* error;
                const previous = [beforeVersions(systemOntology), intVersions].map(storageModelSignature);
                const current = storageModelSignature(systemOntology);
                const stamp = Table.make<{ signature: string }>({
                    name: JSON.stringify(["ontology", options.namespace, "model"]),
                });
                const upgraded = yield* options.tables
                    .transaction((tx) =>
                        Effect.gen(function* () {
                            const saved = yield* tx.get(stamp, "definition");
                            if (saved?.signature === current) return true;
                            if (!saved || !previous.includes(saved.signature)) return false;
                            yield* tx.put(stamp, "definition", { signature: current });
                            return true;
                        })
                    )
                    .pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pins", cause)));
                if (!upgraded) return yield* error;
                return yield* open(systemOntology);
            })
        )
    );
});

/** An ordinary owned ontology for durable intent/status: the replica's system ontology (its
 * downloads, and its own status row). The reconciler alone acquires graph demand; writes use the
 * normal action/receipt/journal path. */
export const makeSystemControl = Effect.fn("Replica.systemControl")(function* (
    options: Parameters<typeof makeQueryPin>[0] & {
        /** The replica's usage, measured when the system ontology's function is called. */
        readonly usage: Effect.Effect<ReplicaUsage, BackendError>;
    }
) {
    const { tables } = options;
    const state = Table.make<PinState>({ name: JSON.stringify(["replica", options.namespace, "query-pin"]) });
    const installations = installedFilesTable(options.namespace);
    const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        work.pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pins", cause)));
    const backend = yield* openSystemStorage({
        tables,
        namespace: JSON.stringify(["replica", options.namespace, "system-control"]),
        maintenance: false,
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
                                    mode: "entity",
                                });
                                const previous = yield* boundary(tables.get(state, record.id));
                                yield* tx.put(type, value);
                                yield* boundary(
                                    tables.put(state, record.id, {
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
                                const previous = yield* boundary(tables.get(state, id));
                                yield* tx.delete(type, id);
                                if (previous)
                                    yield* boundary(
                                        tables.put(state, id, {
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
        const legacy = yield* makeOwnedBackend({
            ir: beforeVersions(pinOntology),
            tables,
            namespace: legacyNamespace,
            maintenance: false,
            mutators: {},
        });
        const { rows } = yield* legacy.loadSubset(objectSubset("Pin"));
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
    }
    const apply = (change: PinUpdate) =>
        backend.applyAction({
            id: crypto.randomUUID(),
            name: "updatePins",
            parameters: { change },
        });
    // Writes keep at most one version of each name. Hold storage to the same rule before any
    // download resumes, so a superseded one never starts again whatever saved it. Normal
    // cancellation releases its roots, and resumes if the process stops first.
    const superseded = supersededPins(
        (yield* backend.loadSubset(objectSubset("Pin"))).rows.map(({ key, value }) => ({
            id: String(key),
            name: String(value.name),
            version: typeof value.version === "number" ? value.version : undefined,
        }))
    );
    if (superseded.length) yield* apply({ remove: superseded });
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
    // Counts go to observers in this process at once, and are saved with the record for
    // observers elsewhere at most once a second.
    const saving = yield* Queue.sliding<void>(1);
    yield* Effect.addFinalizer(() => Queue.shutdown(saving));
    const unsaved = new Set<string>();
    const observers = makePinObservers({
        blobs: options.blobs,
        installation: (id) =>
            boundary(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        const current = yield* tx.get(state, id);
                        if (current?.removed || !current?.installed) return;
                        // Older downloads have no saved handles until the first successful refresh.
                        const files = yield* tx.get(installations, id);
                        return files?.generation === current.installed.generation ? files : undefined;
                    })
                )
            ),
        evaluate: (id, generation) =>
            Effect.gen(function* () {
                const current = yield* boundary(tables.get(state, id));
                if (!current || current.removed) return undefined;
                const definition = [current.installed, current.desired].find(
                    (pin) => pin?.generation === generation
                );
                if (!definition) return undefined;
                // Local rows only: the download retains them, and evaluating requests nothing.
                const { value } = yield* executeQuery(definition.query, {
                    reader: {
                        ir: options.ir,
                        loadSubset: (objectType, query) => options.engine.loadSubset(objectType, query),
                    },
                    inputs: definition.inputs,
                    context: options.context,
                    mode: "entity",
                });
                return value;
            }),
        saved: (id) =>
            backend.storage
                .read((tx) => tx.get("Pin", id))
                .pipe(
                    Effect.map((row) => {
                        const progress = row?.progress as PinRecord["progress"];
                        return row && progress
                            ? { id, generation: String(row.generation), ...progress }
                            : undefined;
                    })
                ),
        changed: (id) => {
            unsaved.add(id);
            Queue.offerUnsafe(saving, undefined);
        },
    });
    const report = (id: string) =>
        backend.storage
            .transaction((tx) =>
                Effect.gen(function* () {
                    const current = yield* boundary(tables.get(state, id));
                    const row = yield* tx.get("Pin", id);
                    if (!row || !current || current.removed || row.generation !== current.desired.generation)
                        return;
                    const ready =
                        current.desired.generation === current.installed?.generation && !current.error;
                    // A replica that has not reported this generation since it opened keeps the
                    // saved counts.
                    const counts = observers.progress(id);
                    const progress =
                        counts?.generation === row.generation
                            ? {
                                  files: counts.files,
                                  downloaded: counts.downloaded,
                                  installed: counts.installed,
                              }
                            : row.progress;
                    if (
                        row.ready === ready &&
                        equalValues(row.error, current.error) &&
                        equalValues(row.progress, progress)
                    )
                        return;
                    yield* tx.put("Pin", { ...row, ready, error: current.error, progress });
                })
            )
            .pipe(Effect.andThen(wake));
    yield* Effect.forever(
        Effect.gen(function* () {
            yield* Queue.take(saving);
            const ids = [...unsaved];
            unsaved.clear();
            yield* Effect.forEach(ids, (id) =>
                report(id).pipe(
                    Effect.catch((error) => Effect.logWarning("Could not save download progress", error))
                )
            );
            yield* Effect.sleep(1000);
        })
    ).pipe(Effect.forkScoped);
    const closeJob = (id: string, scope: Scope.Closeable) => {
        jobs.delete(id);
        observers.forget(id);
        return Scope.close(scope, Exit.void);
    };
    const reconcile = Effect.fn("Replica.pins.reconcile")(function* () {
        const desired = (yield* boundary(tables.query(state))).filter((row) => row.key !== "head");
        const present = new Set(desired.map((row) => String(row.key)));
        for (const [id, job] of jobs) if (!present.has(id)) yield* closeJob(id, job.scope);
        for (const row of desired) {
            const id = String(row.key);
            const generation = row.value.desired.generation;
            let job = jobs.get(id);
            if (!job) {
                const scope = yield* Scope.fork(owner);
                const pin = yield* Scope.provide(
                    makeQueryPin({
                        ...options,
                        id,
                        onStatusChanged: report(id),
                        events: observers.events(id),
                    }),
                    scope
                );
                job = { scope, pin, generation };
                jobs.set(id, job);
                if (!options.live) yield* pin.refresh;
            } else if (job.generation !== generation) {
                job.generation = generation;
                yield* job.pin.scheduleRefresh();
            }
            // A one-shot refresh finishes removal inline. There is no journal worker to
            // reconcile the now-absent row and discard its progress before the next observation.
            if (!options.live && row.value.removed && job.generation === generation)
                yield* closeJob(id, job.scope);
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
        apply(change).pipe(Effect.andThen(options.live ? Effect.void : reconcile()), Effect.asVoid);
    const list = backend
        .loadSubset(objectSubset("Pin"))
        .pipe(
            Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.rows, (row) =>
                    Schema.decodeUnknownEffect(PinRecordSchema)(row.value).pipe(boundary)
                )
            )
        );
    // The system ontology as served. Usage measures the replica's own storage, so it answers
    // outside this backend's read transaction rather than nested in it. Unset values are left
    // out, as the function's return type describes them.
    const served: typeof backend = {
        ...backend,
        executeFunction: (name, parameters) =>
            name === REPLICA_USAGE_QUERY
                ? Effect.map(options.usage, (usage) => JSON.parse(JSON.stringify(usage)) as unknown)
                : backend.executeFunction(name, parameters),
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
        observe: observers.observe,
    };
    // The row as last saved or found. Only this function writes it, and the status is recomputed
    // on every change of the replica, so an unchanged record skips storage altogether.
    let saved: ReplicaStatusRecord | undefined;
    /** Save the replica's status row when it changed. */
    const writeStatus = (record: ReplicaStatusRecord) =>
        Effect.suspend(() =>
            saved && equalValues(saved, record)
                ? Effect.void
                : backend.storage
                      .transaction((tx) =>
                          Effect.gen(function* () {
                              const current = yield* tx.get("Replica", REPLICA_STATUS_ID);
                              if (current && equalValues(current, record)) return;
                              yield* tx.put("Replica", record as never);
                          })
                      )
                      .pipe(
                          Effect.tap(() =>
                              Effect.sync(() => {
                                  saved = record;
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
