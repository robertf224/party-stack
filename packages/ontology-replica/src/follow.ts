import { queryHandler } from "@party-stack/ontology-backend";
import { BackendError } from "@party-stack/ontology-backend";
import { ontologyDefinitionContractHash, ontologyDefinitionSignature } from "@party-stack/ontology-storage";
import {
    Cause,
    Deferred,
    Effect,
    Exit,
    Option,
    Result,
    Schedule,
    Scope,
    Semaphore,
    Stream,
    SubscriptionRef,
} from "effect";
import { content, kernel, upstream, replicaContent } from "./internal.js";
import type { ReplicaService as KernelService } from "./engine.js";
import type { ReplicaService } from "./service.js";
import type { ReplicaStatus } from "./status.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** The definitions a replica follows: the current one first, then each new one. */
export interface DefinitionSource {
    readonly changes: Stream.Stream<OntologyIR, BackendError>;
    /** Look again, after a request failed with `SchemaMismatch`. */
    readonly revalidate?: (hint: {
        readonly objectTypes: readonly string[];
    }) => Effect.Effect<void, BackendError>;
}

const subsetType = (subset: unknown) => {
    const value = subset as
        | { objectType?: unknown; from?: { source?: { objectType?: unknown } } }
        | undefined;
    const type = value?.objectType ?? value?.from?.source?.objectType;
    return typeof type === "string" ? [type] : [];
};
/**
 * A backend that asks the definition source to look again when a request fails with
 * `SchemaMismatch`: the provider no longer knows something this definition references. If the
 * definition changed, the replica reopens under it; if not, the error stands. The request's
 * error is returned unchanged either way.
 */
export const revalidateOnMismatch = (
    backend: OntologyBackendService,
    revalidate: NonNullable<DefinitionSource["revalidate"]>
): OntologyBackendService => {
    const check =
        (objectTypes: readonly string[]) =>
        <A, R>(effect: Effect.Effect<A, BackendError, R>) =>
            Effect.tapError(effect, (error) =>
                error.kind === "SchemaMismatch"
                    ? Effect.forkDetach(
                          revalidate({ objectTypes }).pipe(
                              Effect.catch((failure) =>
                                  Effect.logWarning("Definition recheck failed", failure)
                              )
                          )
                      )
                    : Effect.void
            );
    return {
        ...backend,
        query: queryHandler(
            (document, settings) => check([])(backend.query(document, settings)),
            (subset, settings) => check(subsetType(subset))(backend.query(subset, settings))
        ),

        // An action the source rejected before committing it, because it was sent under a
        // definition the source no longer serves, stays queued: it is sent again once the
        // replica reopens under the definition the source has now.
        applyAction: (request) =>
            check([])(backend.applyAction(request)).pipe(
                Effect.mapError((error) =>
                    error.kind === "SchemaMismatch" && error.actionOutcome === "not-committed"
                        ? new BackendError({
                              operation: error.operation,
                              kind: "Unavailable",
                              retryable: true,
                              actionOutcome: "not-committed",
                              message: "The definition changed; the action is sent again under the new one.",
                              cause: error,
                          })
                        : error
                )
            ),
        executeFunction: (...call) => check([])(backend.executeFunction(...call)),
        ...(backend.streamFunction && {
            streamFunction: (...args) =>
                backend.streamFunction!(...args).pipe(
                    Stream.catch((error) => Stream.fromEffect(check([])(Effect.fail(error))))
                ),
        }),
        ...(backend.validateAction && {
            validateAction: (name, parameters, settings) =>
                check([])(backend.validateAction!(name, parameters, settings)),
        }),
        ...(backend.resolveActionParameters && {
            resolveActionParameters: (name, parameters) =>
                check([])(backend.resolveActionParameters!(name, parameters)),
        }),
    };
};

/** One engine opened under one definition. Replaced, never mutated, when the definition changes. */
interface Generation {
    readonly ir: OntologyIR;
    readonly service: ReplicaService;
    readonly scope: Scope.Closeable;
    /** Resolved before the scope closes, so calls running on this generation move to the next. */
    readonly closing: Deferred.Deferred<void>;
    /** Writes hold one permit; closing takes them all, so a write is never cut off mid-way. */
    readonly writes: Semaphore.Semaphore;
    closed: boolean;
}
type State =
    | { readonly _tag: "opening" }
    | { readonly _tag: "open"; readonly generation: Generation }
    | { readonly _tag: "failed"; readonly error: BackendError };

const WRITE_PERMITS = 1 << 20;

const signature = (ir: OntologyIR) => {
    try {
        return ontologyDefinitionSignature(ir);
    } catch {
        // Definitions read from metadata may carry fields the signature's schema rejects;
        // compare those whole. Opening an unusable definition reports its own error.
        return JSON.stringify(ir);
    }
};

/**
 * A replica that follows its definition. Each definition opens an engine behind the same
 * handle; a new definition closes the engine and opens another, whose startup transaction
 * clears only what the change requires (`onDefinitionChange`). Reads and waits that were
 * running move to the new engine, writes finish before it closes, live queries switch to it,
 * and demand held across the change is acquired again.
 */
export const followReplicaDefinition = Effect.fnUntraced(function* (options: {
    readonly definition: DefinitionSource;
    readonly open: (ir: OntologyIR) => Effect.Effect<ReplicaService, BackendError, Scope.Scope>;
    /** Runs between closing the engine for `previous` and opening the one for `next`. */
    readonly changed?: (previous: OntologyIR, next: OntologyIR) => Effect.Effect<void>;
}): Effect.fn.Return<ReplicaService, BackendError, Scope.Scope> {
    const owner = yield* Effect.scope;
    const state = yield* SubscriptionRef.make<State>({ _tag: "opening" });
    let current: Generation | undefined;
    // What synchronous getters report while the next engine opens: the last one that opened.
    let latest: Generation | undefined;
    // A newer definition that could not be opened, reported in `status.definition.error`.
    type DefinitionError = NonNullable<NonNullable<ReplicaStatus["definition"]>["error"]>;
    const failed = yield* SubscriptionRef.make<DefinitionError | undefined>(undefined);

    const close = Effect.fnUntraced(function* (generation: Generation) {
        // Children and server streams bound to this engine reconnect to the next one.
        yield* (
            (generation.service as unknown as { readonly [kernel]?: KernelService })[kernel]?.retire(
                new BackendError({
                    operation: "replica.definition",
                    kind: "Unavailable",
                    retryable: true,
                    message: "The replica is reopening under a new definition.",
                })
            ) ?? Effect.void
        );
        yield* generation.writes.withPermits(WRITE_PERMITS)(
            Effect.sync(() => {
                generation.closed = true;
            })
        );
        yield* Deferred.succeed(generation.closing, undefined);
        yield* Scope.close(generation.scope, Exit.void);
    });
    const openGeneration = Effect.fnUntraced(function* (ir: OntologyIR) {
        const scope = yield* Scope.fork(owner);
        const opened = yield* Effect.exit(Scope.provide(options.open(ir), scope));
        if (Exit.isFailure(opened)) {
            yield* Scope.close(scope, opened);
            return yield* Effect.failCause(opened.cause);
        }
        return {
            ir,
            service: opened.value,
            scope,
            closing: yield* Deferred.make<void>(),
            writes: yield* Semaphore.make(WRITE_PERMITS),
            closed: false,
        } satisfies Generation;
    });
    const apply = Effect.fnUntraced(function* (ir: OntologyIR) {
        const previous = current;
        if (previous && signature(previous.ir) === signature(ir))
            return yield* SubscriptionRef.set(failed, undefined);
        if (previous) {
            yield* SubscriptionRef.set(state, { _tag: "opening" });
            current = undefined;
            yield* close(previous);
            if (options.changed) yield* options.changed(previous.ir, ir);
        }
        const opened = yield* Effect.exit(openGeneration(ir));
        if (Exit.isSuccess(opened)) {
            current = latest = opened.value;
            yield* SubscriptionRef.set(failed, undefined);
            yield* SubscriptionRef.set(state, { _tag: "open", generation: opened.value });
            return;
        }
        const error = Exit.findErrorOption(opened).pipe(
            Option.getOrElse(
                () =>
                    new BackendError({
                        operation: "replica.definition",
                        kind: "Internal",
                        retryable: false,
                        message: "The replica could not open under its new definition.",
                    })
            )
        );
        yield* Effect.logWarning("Replica could not open under a new definition", error);
        yield* SubscriptionRef.set(failed, {
            kind: error.kind,
            message: error.message,
            ...Option.match(yield* Effect.option(ontologyDefinitionContractHash(ir)), {
                onNone: () => ({}),
                onSome: (hash) => ({ hash }),
            }),
        });
        // The failed startup transaction rolled back, so the cache still matches the previous
        // definition. Keep serving it until the source supplies one that opens.
        if (previous) {
            const restored = yield* Effect.exit(openGeneration(previous.ir));
            if (Exit.isSuccess(restored)) {
                current = latest = restored.value;
                yield* SubscriptionRef.set(state, { _tag: "open", generation: restored.value });
                return;
            }
        }
        yield* SubscriptionRef.set(state, { _tag: "failed", error });
    });
    yield* Effect.addFinalizer(() => (current ? close(current) : Effect.void));

    const ready = SubscriptionRef.changes(state).pipe(
        Stream.filter((value) => value._tag !== "opening"),
        Stream.runHead,
        Effect.flatMap((value) => {
            const settled = Option.getOrUndefined(value);
            return settled?._tag === "open"
                ? Effect.succeed(settled.generation)
                : Effect.fail(
                      settled?._tag === "failed"
                          ? settled.error
                          : new BackendError({
                                operation: "replica.definition",
                                kind: "Unavailable",
                                retryable: true,
                                message: "The replica is closed.",
                            })
                  );
        })
    );
    // The definition source may fail transiently (a metadata request, a dropped connection).
    // The replica keeps its current definition and subscribes again.
    const first = yield* Deferred.make<void, BackendError>();
    yield* options.definition.changes.pipe(
        Stream.changesWith((left, right) => left === right),
        // Opening is never interrupted midway; a newer definition waits for it.
        Stream.runForEach((ir) =>
            Effect.andThen(Effect.uninterruptible(apply(ir)), Deferred.succeed(first, undefined))
        ),
        Effect.andThen(
            Effect.fail(
                new BackendError({
                    operation: "replica.definition",
                    kind: "Unavailable",
                    retryable: true,
                    message: "The definition source ended.",
                })
            )
        ),
        // A defect in the source must still fail the open (and be retried), not leave it waiting.
        Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            const error = Cause.findErrorOption(cause);
            return Effect.fail(
                error._tag === "Some"
                    ? error.value
                    : new BackendError({
                          operation: "replica.definition",
                          kind: "Internal",
                          retryable: true,
                          message: "The definition source failed unexpectedly.",
                          cause: Cause.squash(cause),
                      })
            );
        }),
        Effect.tapError((error) =>
            Effect.andThen(
                Deferred.fail(first, error),
                // The replica keeps its definition; status reports why it cannot read a new one.
                Effect.andThen(
                    SubscriptionRef.set(failed, { kind: error.kind, message: error.message }),
                    Effect.logWarning("Replica definition source failed", error)
                )
            )
        ),
        Effect.retry(Schedule.spaced("5 seconds")),
        Effect.forkIn(owner)
    );
    yield* Deferred.await(first);
    yield* ready;

    /** Reads and waits: if the engine closes first, run again on the next one. */
    const read = <A, E, R>(run: (service: ReplicaService) => Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
            while (true) {
                const generation = yield* ready;
                const result = yield* Effect.raceFirst(
                    Effect.map(run(generation.service), Option.some),
                    Effect.as(Deferred.await(generation.closing), Option.none<A>())
                );
                if (Option.isSome(result)) return result.value;
            }
        });
    /** Writes finish on the engine they started on; one that arrives while it closes waits for the next. */
    const write = <A, E, R>(run: (service: ReplicaService) => Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
            while (true) {
                const generation = yield* ready;
                const result = yield* generation.writes.withPermit(
                    Effect.suspend(() =>
                        generation.closed
                            ? Effect.succeed(Option.none<A>())
                            : Effect.map(run(generation.service), Option.some)
                    )
                );
                if (Option.isSome(result)) return result.value;
            }
        });
    /** Live streams switch to each new engine and emit from it. */
    const follow = <A>(
        run: (service: ReplicaService) => Stream.Stream<A, BackendError>
    ): Stream.Stream<A, BackendError> =>
        SubscriptionRef.changes(state).pipe(
            Stream.switchMap((value) =>
                value._tag === "open"
                    ? run(value.generation.service).pipe(
                          Stream.interruptWhen(Deferred.await(value.generation.closing)),
                          Stream.catch((error) =>
                              value.generation.closed ? Stream.empty : Stream.fail(error)
                          )
                      )
                    : value._tag === "failed"
                      ? Stream.fail(value.error)
                      : Stream.empty
            )
        );
    const withDefinitionError = (status: ReplicaStatus, error: DefinitionError | undefined): ReplicaStatus =>
        error && status.definition ? { ...status, definition: { ...status.definition, error } } : status;
    const generationValue =
        <A>(pick: (service: ReplicaService) => A) =>
        () =>
            pick(latest!.service);

    const acquire: ReplicaService["demand"]["acquire"] = (subset, settings) =>
        Effect.gen(function* () {
            const caller = yield* Effect.scope;
            const holdOn = (generation: Generation, demand: typeof settings) =>
                Effect.gen(function* () {
                    // Forked from the engine's scope so its release runs before the engine closes.
                    const held = yield* Scope.fork(generation.scope);
                    yield* Scope.addFinalizer(caller, Scope.close(held, Exit.void));
                    return yield* Scope.provide(generation.service.demand.acquire(subset, demand), held).pipe(
                        Effect.onError((cause) => Scope.close(held, Exit.failCause(cause)))
                    );
                });
            type Held = { generation: Generation; receipt: { readonly revision: number } };
            let held: Held | undefined;
            while (!held) {
                const generation = yield* ready;
                const result = yield* Effect.raceFirst(
                    Effect.map(holdOn(generation, settings), (receipt) =>
                        Option.some({ generation, receipt })
                    ),
                    Effect.as(Deferred.await(generation.closing), Option.none<Held>())
                );
                held = Option.getOrUndefined(result);
            }
            const initial = held.generation;
            // Later engines: hold the same demand again, without waiting for it to complete.
            yield* SubscriptionRef.changes(state).pipe(
                Stream.filterMap((value) =>
                    value._tag === "open" && value.generation !== initial
                        ? Result.succeed(value.generation)
                        : Result.fail(undefined)
                ),
                Stream.runForEach((generation) =>
                    holdOn(
                        generation,
                        settings?.localOnly ? settings : { ...settings, resultType: "cached" }
                    ).pipe(
                        Effect.catch((error) =>
                            Effect.logWarning("Demand could not be held under the new definition", error)
                        )
                    )
                ),
                Effect.forkIn(caller)
            );
            return held.receipt;
        });

    const handle: ReplicaService = {
        get ir() {
            return latest!.ir;
        },
        get context() {
            return latest!.service.context;
        },
        get sourceId() {
            return latest!.service.sourceId;
        },
        get upstreamKind() {
            return latest!.service.upstreamKind;
        },
        get network() {
            return latest!.service.network;
        },
        get authentication() {
            return latest!.service.authentication;
        },
        definition: {
            current: Effect.map(ready, (generation) => generation.ir),
            changes: SubscriptionRef.changes(state).pipe(
                Stream.filterMap((value) =>
                    value._tag === "open" ? Result.succeed(value.generation.ir) : Result.fail(undefined)
                ),
                Stream.changes
            ),
        },
        get: (type, key) => read((service) => service.get(type, key)),
        readSubset: (subset) => read((service) => service.readSubset(subset)),
        confirmed: {
            get: (type, key) => read((service) => service.confirmed.get(type, key)),
            readSubset: (subset) => read((service) => service.confirmed.readSubset(subset)),
        },
        encrypt: (request) => read((service) => service.encrypt(request)),
        decrypt: (value, settings) => read((service) => service.decrypt(value, settings)),
        attachments: {
            create: (input, settings) => write((service) => service.attachments.create(input, settings)),
            open: (value, settings) => read((service) => service.attachments.open(value, settings)),
            blob: (value) => read((service) => service.attachments.blob(value)),
            metadata: (value, settings) => read((service) => service.attachments.metadata(value, settings)),
        },
        executeFunction: (...call) => read((service) => service.executeFunction(...call)),
        // Repeating a function call can incur costs or duplicate earlier deltas.
        // Never automatically start a second invocation after a schema change.
        streamFunction: (...args) =>
            Stream.unwrap(
                Effect.map(ready, (generation) =>
                    generation.service.streamFunction(...args).pipe(
                        Stream.interruptWhen(
                            Deferred.await(generation.closing).pipe(
                                Effect.andThen(
                                    Effect.fail(
                                        new BackendError({
                                            operation: "streamFunction",
                                            kind: "SchemaMismatch",
                                            retryable: false,
                                            message: "The definition changed during the stream.",
                                        })
                                    )
                                )
                            )
                        )
                    )
                )
            ),
        query: (document, settings) => read((service) => service.query(document, settings)),
        actions: {
            resolveParameters: (name, parameters) =>
                read((service) => service.actions.resolveParameters(name, parameters)),
            validate: (name, parameters, settings) =>
                read((service) => service.actions.validate(name, parameters, settings)),
            apply: Effect.fn("Replica.applyAction")(function* (request, settings) {
                yield* handle.outbox.enqueue(request, { optimistic: settings?.optimistic });
                const receipt = yield* handle.outbox.wait(request.id);
                if (!receipt)
                    return yield* new BackendError({
                        operation: "applyAction",
                        kind: "ResultExpired",
                        message: "Action result is unavailable.",
                        retryable: false,
                        actionOutcome: "unknown",
                    });
                return receipt;
            }),
        },
        liveQuery: (document, settings) => follow((service) => service.liveQuery(document, settings)),
        demand: {
            get readLimits() {
                return latest!.service.demand.readLimits;
            },
            acquire,
            pins: {
                backend: read((service) => service.demand.pins.backend),
                list: read((service) => service.demand.pins.list),
                changes: follow((service) => service.demand.pins.changes),
                set: (pin) => write((service) => service.demand.pins.set(pin)),
                remove: (id) => write((service) => service.demand.pins.remove(id)),
                update: (change) => write((service) => service.demand.pins.update(change)),
                clear: (name) => write((service) => service.demand.pins.clear(name)),
            },
        },
        outbox: {
            enqueue: (request, settings) => write((service) => service.outbox.enqueue(request, settings)),
            ir: latest!.service.outbox.ir,
            liveQuery: (document, settings) =>
                follow((service) => service.outbox.liveQuery(document, settings)),
            entries: read((service) => service.outbox.entries),
            get: (id) => read((service) => service.outbox.get(id)),
            wait: (id, settings) => read((service) => service.outbox.wait(id, settings)),
            edit: (id, request) => write((service) => service.outbox.edit(id, request)),
            retry: (id) => write((service) => service.outbox.retry(id)),
            remove: (id) => write((service) => service.outbox.remove(id)),
        },
        status: {
            get: Effect.zipWith(
                read((service) => service.status.get),
                SubscriptionRef.get(failed),
                withDefinitionError
            ),
            changes: Stream.zipLatestWith(
                follow((service) => service.status.changes),
                SubscriptionRef.changes(failed),
                withDefinitionError
            ),
        },
        syncOnce: read((service) => service.syncOnce),
        revalidate: read((service) => service.revalidate),
        collectGarbage: (settings) => read((service) => service.collectGarbage(settings)),
        usage: read((service) => service.usage),
    };
    // Server composition reads the engine of the current generation.
    Object.defineProperty(handle, kernel, {
        get: generationValue(
            (service) => (service as unknown as { readonly [kernel]: KernelService })[kernel]
        ),
    });
    Object.defineProperty(handle, content, { get: generationValue(replicaContent) });
    Object.defineProperty(handle, upstream, {
        get: generationValue(
            (service) => (service as unknown as { readonly [upstream]?: unknown })[upstream]
        ),
    });
    return handle;
});
