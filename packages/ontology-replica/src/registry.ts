import { classifyBackendFailure, BackendError } from "@party-stack/ontology-backend";
import { OntologyDescriptionCodec } from "@party-stack/ontology-backend/description";
import { protocolValueCodec } from "@party-stack/ontology-backend/protocol";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { replicaOwner } from "@party-stack/ontology-spec/utils";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime, Platform } from "@party-stack/runtime";
import { makeTraceCapture } from "@party-stack/runtime/tracing";
import { Effect, Exit, Scope, Schema, Semaphore, Tracer } from "effect";
import { replicaUpstream } from "./internal.js";
import { makeReplica } from "./make.js";
import type { ReplicaBackendFactory } from "./make.js";
import type { ReplicaConfiguration, ReplicaDefinition, ReplicaService } from "./service.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyDescription } from "@party-stack/ontology-backend/description";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { RuntimePartition, RuntimeService } from "@party-stack/runtime";
import type { TraceStore } from "@party-stack/runtime/tracing";

export interface ReplicaRegistrationCommon extends Omit<ReplicaConfiguration, "ir"> {
    /** Defaults to the selected ontology name. Independent of the authenticated partition. */
    readonly namespace?: string;
}
export type ReplicaRegistration = ReplicaRegistrationCommon & {
    /** Identifies a retained grant path and local account when the remote source
     * alone is insufficient to distinguish two views of the same instance. */
    readonly referenceKey?: { readonly instance: string; readonly route: string };
    /** Accepted protocol binding for the first definition, retained for an offline restart. */
    readonly bootstrap?: OntologyDescription;
    /**
     * Static or dynamic (see `makeReplica`). A dynamic replica reopens under the definition it
     * last had open, then follows its metadata, so it starts offline.
     */
    readonly definition: ReplicaDefinition;
    readonly backend: OntologyBackendService | ReplicaBackendFactory;
};
export interface RegisteredReplica {
    readonly ir: ReplicaConfiguration["ir"];
    readonly context: Record<string, unknown>;
    readonly replica: ReplicaService;
    readonly backend: OntologyBackendService;
    readonly runtime: RuntimeService;
    readonly traces?: TraceStore;
}
export interface StoredReplicaPartition {
    readonly referenceKey?: { readonly instance: string; readonly route: string };
    readonly ontology: string;
    readonly partition: RuntimePartition["Service"];
    /** The context the partition was opened for. Reopening with the same context reuses the
     * partition without reading the definition first. */
    readonly context?: Record<string, unknown>;
    readonly bootstrap?: OntologyDescription;
    /** @deprecated Written by older versions, which stored the definition here; read as the
     * definition to open under until the replica's metadata has it. */
    readonly definition?: { readonly ir: OntologyIR; readonly context: Record<string, unknown> };
    /** @deprecated Written by older versions as a pending replacement; read as the bootstrap. */
    readonly rebuild?: { readonly description: OntologyDescription };
}
/** Partition inventory and native acquisition for a host that owns resource lifetimes. */
export const makeReplicaPartitionCatalog = Effect.fn("ReplicaPartitions.make")(function* (scope?: string) {
    if (scope !== undefined && !Schema.is(Schema.NonEmptyString)(scope))
        return yield* new BackendError({
            operation: "replica-registry.configure",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "Replica scope must be nonempty when provided.",
        });
    const platform = yield* Platform;
    const protect = <A, E, R>(work: Effect.Effect<A, E, R>, operation = "replica-registry") =>
        work.pipe(Effect.mapError((error) => classifyBackendFailure(operation, error)));
    const metadata = yield* protect(
        platform.acquire({
            owner: "replica-registry",
            namespace: scope === undefined ? "default" : JSON.stringify(["replica-scope", scope]),
        })
    );
    const partitionNamespace = (namespace: string) =>
        scope === undefined ? namespace : JSON.stringify(["replica-scope", scope, namespace]);
    const codec = Schema.Struct({
        ontology: Schema.NonEmptyString,
        partition: Schema.Struct({ owner: Schema.String, namespace: Schema.NonEmptyString }),
        context: Schema.optional(protocolValueCodec(Schema.Record(Schema.String, Schema.Unknown))),
        referenceKey: Schema.optional(
            Schema.Struct({ instance: Schema.NonEmptyString, route: Schema.NonEmptyString })
        ),
        bootstrap: Schema.optional(OntologyDescriptionCodec),
        definition: Schema.optional(
            Schema.Struct({
                ir: protocolValueCodec(OntologyIRSchema),
                context: protocolValueCodec(Schema.Record(Schema.String, Schema.Unknown)),
            })
        ),
        rebuild: Schema.optional(Schema.Struct({ description: OntologyDescriptionCodec })),
    });
    // A record retains a full definition. Lookup, open and restore all read the
    // same stored row; decoding and validating a large provider IR repeatedly
    // dominates native startup. Reuse the decoded record for identical stored
    // data. Records are immutable values, so sharing one decoding is safe and
    // also lets per-definition signature caches recognize the same IR.
    // An older record may contain a constraint the current runtime cannot
    // interpret. Never strip it and restore coverage under a weaker schema.
    const decodeRecord = Schema.decodeUnknownSync(codec, { onExcessProperty: "error" });
    const decoded = new Map<string, StoredReplicaPartition>();
    // Through the value codec: keys are ordered and dates, bigints, maps and sets are kept.
    const recordIdentity = Table.make<unknown>({ name: "record-identity" });
    const recordKey = (input: unknown) => {
        try {
            return recordIdentity.encode(input);
        } catch {
            return undefined;
        }
    };
    const decodeCached = (input: unknown) => {
        const key = recordKey(input);
        if (key === undefined) return decodeRecord(input);
        const cached = decoded.get(key);
        if (cached) {
            decoded.delete(key);
            decoded.set(key, cached);
            return cached;
        }
        const value = decodeRecord(input);
        decoded.set(key, value);
        if (decoded.size > 8) decoded.delete(decoded.keys().next().value!);
        return value;
    };
    const table = Table.make<StoredReplicaPartition>({
        name: "replica-partitions",
        codec: { encode: Schema.encodeSync(codec), decode: decodeCached },
    });

    const active = new Map<string, { scope: Scope.Closeable }>();
    const partitionOwners = new Map<string, string>();
    const gate = yield* Semaphore.make(1);
    const sameContext = (left: Record<string, unknown>, right: Record<string, unknown>) =>
        recordKey(left) !== undefined && recordKey(left) === recordKey(right);
    /** A bootstrap must describe the same upstream source, for the account the partition holds. */
    const checkBootstrap = (
        description: OntologyDescription,
        stored?: Pick<StoredReplicaPartition, "bootstrap" | "context">,
        reopening = false
    ) => {
        const previous = stored?.bootstrap?.replicaIdentity;
        const claimsChanged =
            reopening &&
            !!previous &&
            previous.key === description.replicaIdentity?.key &&
            previous.access !== description.replicaIdentity.access;
        return !claimsChanged &&
            stored?.context !== undefined &&
            !sameContext(description.context ?? {}, stored.context)
            ? Effect.fail(
                  new BackendError({
                      operation: "replica.bootstrap",
                      kind: "SourceMismatch",
                      retryable: false,
                      message: "The bootstrap belongs to a different context.",
                  })
              )
            : stored?.bootstrap &&
                (stored.bootstrap.sourceId !== description.sourceId ||
                    (!claimsChanged && !sameContext(previous ?? {}, description.replicaIdentity ?? {})) ||
                    Boolean(stored.bootstrap.speculative) !== Boolean(description.speculative))
              ? Effect.fail(
                    new BackendError({
                        operation: "replica.bootstrap",
                        kind: "SourceMismatch",
                        retryable: false,
                        message: "The bootstrap belongs to a different upstream source.",
                    })
                )
              : Effect.void;
    };
    const open = Effect.fn("ReplicaPartitions.open")(function* (
        ontology: string,
        configuration: ReplicaRegistration
    ) {
        if (active.has(ontology))
            return yield* new BackendError({
                operation: "replica.open",
                kind: "Conflict",
                retryable: false,
                message: "This replica already has an active owner.",
            });
        const scope = yield* Scope.fork(yield* Effect.scope);
        const entry = { scope };
        active.set(ontology, entry);
        yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
                if (active.get(ontology) === entry) active.delete(ontology);
            })
        );
        return yield* Scope.provide(
            Effect.gen(function* () {
                const definition = configuration.definition;
                const context = configuration.context ?? {};
                const stored = yield* protect(metadata.tables.get(table, ontology));
                if (stored && stored.referenceKey?.instance !== configuration.referenceKey?.instance)
                    return yield* new BackendError({
                        operation: "replica.bootstrap",
                        kind: "SourceMismatch",
                        retryable: false,
                        message: "This download belongs to a different account or ontology reference.",
                    });
                const namespace = partitionNamespace(configuration.namespace ?? ontology);
                const storedContext = stored?.context ?? stored?.definition?.context;
                const known =
                    stored?.partition.namespace === namespace &&
                    storedContext !== undefined &&
                    sameContext(storedContext, context)
                        ? stored
                        : undefined;
                // Account identity precedes schema discovery. This also lets the
                // metadata replica itself reopen without a preliminary network read.
                const binding = configuration.bootstrap?.replicaIdentity;
                const owner = yield* Effect.try({
                    try: () => (binding ? "hosted:" + binding.key : replicaOwner(context)),
                    catch: (cause) => classifyBackendFailure("replica-registry.account", cause),
                });
                let partition = { owner, namespace };
                if (
                    stored?.partition.namespace === namespace &&
                    stored.partition.owner.startsWith("context:")
                ) {
                    // Only an exact, single-account legacy selector proves ownership.
                    // In particular, a tenant-only record may have someone else's outbox.
                    const legacy = stored.partition.owner;
                    const user = context.user;
                    const matches =
                        !binding &&
                        user !== undefined &&
                        ["user", "userId"].some(
                            (field) =>
                                (storedContext?.user ?? storedContext?.[field]) === user &&
                                legacy === "context:" + JSON.stringify([[[field], typeof user, user]])
                        );
                    if (!matches)
                        return yield* new BackendError({
                            operation: "replica.open",
                            kind: "SourceMismatch",
                            retryable: false,
                            message:
                                "Cannot prove ownership of this legacy partition. Drain or explicitly migrate it with the previous client.",
                        });
                    partition = stored.partition;
                }
                const partitionKey = JSON.stringify([partition.owner, partition.namespace]);
                const previous = partitionOwners.get(partitionKey);
                if (previous && previous !== ontology)
                    return yield* new BackendError({
                        operation: "replica-registry.acquire",
                        kind: "InvalidConfiguration",
                        retryable: false,
                        message:
                            "Different ontology names resolved to the same replica partition. Resolve aliases to a canonical name before acquisition.",
                    });
                partitionOwners.set(partitionKey, ontology);
                yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                        if (partitionOwners.get(partitionKey) === ontology)
                            partitionOwners.delete(partitionKey);
                    })
                );
                if (configuration.bootstrap) {
                    yield* checkBootstrap(
                        configuration.bootstrap,
                        configuration.referenceKey ? stored : known,
                        true
                    );
                    if (
                        typeof configuration.backend !== "function" &&
                        configuration.bootstrap.sourceId !== configuration.backend.sourceId
                    )
                        return yield* new BackendError({
                            operation: "replica.bootstrap",
                            kind: "SourceMismatch",
                            retryable: false,
                            message: "The bootstrap does not describe the selected backend.",
                        });
                }
                const runtime = yield* protect(platform.acquire(partition));
                const traces = yield* makeTraceCapture();
                const work = makeReplica({
                    ...configuration,
                    accessRevision: binding?.access ?? configuration.accessRevision,
                    // Only a definition an older version recorded: a first open waits for the
                    // replica's metadata replica, so the metadata is cached before it returns.
                    ...(definition.kind !== "static" && known?.definition
                        ? { retained: known.definition.ir }
                        : {}),
                }).pipe(Effect.provideService(Runtime, runtime));
                const replica = yield* traces
                    ? work.pipe(Effect.provideService(Tracer.Tracer, traces.tracer))
                    : work;
                // Reopening the same partition for the same context needs no rewrite. Records
                // from older versions are rewritten without the definition they kept.
                const unchanged =
                    stored !== undefined &&
                    stored.context !== undefined &&
                    !stored.definition &&
                    !stored.rebuild &&
                    stored.partition.owner === partition.owner &&
                    stored.partition.namespace === partition.namespace &&
                    sameContext(stored.context, context) &&
                    stored.referenceKey?.route === configuration.referenceKey?.route &&
                    stored.bootstrap === configuration.bootstrap;
                if (!unchanged)
                    yield* protect(
                        metadata.tables.put(table, ontology, {
                            ontology,
                            partition,
                            context,
                            ...(configuration.referenceKey && { referenceKey: configuration.referenceKey }),
                            ...(configuration.bootstrap ? { bootstrap: configuration.bootstrap } : {}),
                        })
                    );
                return {
                    ir: replica.ir,
                    context: configuration.context ?? {},
                    replica,
                    // A followed definition may build its backend per definition; servers read
                    // the current one from the replica.
                    backend: replicaUpstream(replica) ?? (configuration.backend as OntologyBackendService),
                    runtime,
                    traces,
                };
            }),
            scope
        ).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)));
    });
    return {
        lookup: (ontology: string, expectedPartition?: RuntimePartition["Service"]) =>
            protect(metadata.tables.get(table, ontology)).pipe(
                Effect.map((stored) =>
                    stored &&
                    (!expectedPartition ||
                        (stored.partition.owner === expectedPartition.owner &&
                            stored.partition.namespace === expectedPartition.namespace))
                        ? stored
                        : undefined
                )
            ),
        saveBootstrap: (ontology: string, description: OntologyDescription) =>
            gate.withPermit(
                protect(
                    metadata.tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const stored = yield* tx.get(table, ontology);
                            if (!stored)
                                return yield* new BackendError({
                                    operation: "replica.bootstrap",
                                    kind: "NotFound",
                                    retryable: false,
                                    message: "The replica partition has not been opened.",
                                });
                            yield* checkBootstrap(description, stored);
                            yield* tx.put(table, ontology, { ...stored, bootstrap: description });
                        })
                    )
                )
            ),
        open: (ontology: string, configuration: ReplicaRegistration) =>
            gate.withPermit(open(ontology, configuration)),
        partitions: protect(
            metadata.tables.query(table).pipe(Effect.map((rows) => rows.map((row) => row.value)))
        ),
        forget: (ontology: string) =>
            gate.withPermit(
                Effect.gen(function* () {
                    const entry = active.get(ontology);
                    if (entry) yield* Scope.close(entry.scope, Exit.void);
                    const stored = yield* protect(
                        metadata.tables.get(table, ontology),
                        "replica.forget.lookup"
                    );
                    if (!stored) return;
                    const shared = (yield* protect(
                        metadata.tables.query(table),
                        "replica.forget.inventory"
                    )).some(
                        (row) =>
                            row.value.ontology !== ontology &&
                            row.value.partition.owner === stored.partition.owner &&
                            row.value.partition.namespace === stored.partition.namespace
                    );
                    if (!shared) {
                        const scope = yield* Scope.make();
                        const runtime = yield* Scope.provide(
                            protect(platform.acquire(stored.partition), "replica.forget.open"),
                            scope
                        ).pipe(
                            Effect.onExit((exit) =>
                                Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void
                            )
                        );
                        yield* Scope.close(scope, Exit.void);
                        yield* protect(runtime.destroy, "replica.forget.destroy");
                    }
                    yield* protect(metadata.tables.delete(table, ontology), "replica.forget.remove");
                })
            ),
    };
});
