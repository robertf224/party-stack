import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Cause, Effect, Exit, Fiber, Queue, Redacted, Schema, Scope, Stream } from "effect";
import { bindQuerySources } from "./querySources.js";
import type {
    OntologyReplicaActionOptions,
    OntologyReplicaActionDraftValidationOptions,
} from "./actions/createOntologyReplicaAction.js";
import type { OntologyApplyActionResult } from "./actions/types.js";
import type {
    CallInputs,
    EncryptActionInput,
    LiveQuery,
    LiveQueryOptions,
    LiveTypedOptions,
    OntologyReplica,
    OntologyReplicaWrites,
    ReferenceContract,
} from "./OntologyReplica.js";
import type { ActionReceipt } from "@party-stack/ontology-backend";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type {
    OntologyDefinition,
    OntologyIR,
    OntologyReference,
    QueryDocument,
} from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryResult } from "@party-stack/ontology-spec/query";
import type { Encrypted } from "@party-stack/ontology-spec/values";

type Operation<A> = Effect.Effect<A, BackendError>;
type Typed = AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Action<C extends OntologyDefinition["actionTypes"][string]> = {
    (
        parameters: CallInputs<C>,
        options?: OntologyReplicaActionOptions
    ): Operation<OntologyApplyActionResult<C extends { returnType: infer T } ? T : unknown>>;
    /** Commit local intent and return its ID, even when the upstream is offline. */
    enqueue(parameters: CallInputs<C>, options?: OntologyReplicaActionOptions): Operation<string>;
    resolveParameters(parameters: Partial<C["parameters"]>): Operation<Partial<C["parameters"]>>;
    validate(parameters: C["parameters"]): ReturnType<ReplicaService["actions"]["validate"]>;
    validateDraft(
        parameters: Partial<C["parameters"]>,
        options?: OntologyReplicaActionDraftValidationOptions<C["parameters"]>
    ): ReturnType<ReplicaService["actions"]["validate"]>;
};

/** All operations are lazy. Interruption releases the caller's interest.
 * A submitted action remains in the outbox until reconciled or explicitly removed. */
export interface OntologyEffects<O extends OntologyDefinition = OntologyDefinition> {
    readonly replica: ReplicaService;
    readonly open: <
        const Id extends string,
        Inferred extends OntologyDefinition,
        Model extends OntologyDefinition = Inferred,
    >(
        reference: OntologyReference<Id, Inferred>,
        contract?: ReferenceContract<Id, Model>
    ) => Effect.Effect<
        EffectOntologyReplica<Model> & {
            readonly view: import("./OntologyReplica.js").ReferencedReplica<Model>;
        },
        BackendError,
        Scope.Scope
    >;
    readonly attachments: ReplicaService["attachments"];
    readonly outbox: ReplicaService["outbox"];
    readonly actions: { [N in keyof O["actionTypes"]]: Action<O["actionTypes"][N]> };
    readonly functions: {
        [N in keyof O["functions"]]: O["functions"][N] extends { stream: true }
            ? (
                  parameters: O["functions"][N]["parameters"]
              ) => Stream.Stream<O["functions"][N]["returnType"], BackendError>
            : (parameters: CallInputs<O["functions"][N]>) => Operation<O["functions"][N]["returnType"]>;
    };
    readonly encrypt: EncryptActionInput<O, "effect">;
    readonly decrypt: <A>(value: Encrypted<A>, options?: { cache?: boolean }) => Operation<A>;
    query<Q extends Typed>(query: Q, ...settings: LiveTypedOptions<Q>): Operation<QueryResult<Q>>;
    query(document: QueryDocument, settings?: LiveQueryOptions): Operation<Record<string, unknown>>;
    /** Latest materialized values. Use replica.liveQuery for ordered change batches. */
    liveQuery<Q extends Typed>(
        query: Q,
        ...settings: LiveTypedOptions<Q>
    ): Stream.Stream<QueryResult<Q>, BackendError>;
    liveQuery(
        document: QueryDocument,
        settings?: LiveQueryOptions
    ): Stream.Stream<Record<string, unknown>, BackendError>;
}

export type EffectOntologyReplica<O extends OntologyDefinition = OntologyDefinition> = OntologyEffects<O> & {
    readonly view: OntologyReplica<O>;
};

export const actionResult = (receipt: ActionReceipt): OntologyApplyActionResult => ({
    receipt,
    attachmentIdMappings: receipt.attachmentIdMappings ? [...receipt.attachmentIdMappings] : undefined,
});

// A consumer may outlive its replica (for example, when switching workspaces).
// End on either scope and detach promptly from the shared materializer.
function snapshots<T>(owner: Scope.Scope, open: () => LiveQuery<T>) {
    return Stream.callback<T, BackendError>(
        (queue) =>
            Effect.gen(function* () {
                const lease = yield* Effect.acquireRelease(Scope.fork(owner), (scope) =>
                    Scope.close(scope, Exit.void)
                );
                const handle = yield* Effect.try({
                    try: open,
                    catch: (cause) => classifyBackendFailure("ontology.liveQuery", cause),
                });
                const unsubscribe = handle.subscribe({
                    onData: (data) => Queue.offerUnsafe(queue, data),
                    onError: (error) => Queue.failCauseUnsafe(queue, Cause.fail(error)),
                });
                yield* Scope.addFinalizer(
                    lease,
                    Effect.sync(() => {
                        unsubscribe();
                        Queue.endUnsafe(queue);
                    })
                );
            }),
        { bufferSize: 1, strategy: "sliding" }
    );
}

export function makeOperations(
    ir: OntologyIR,
    replica: ReplicaService,
    owner: Scope.Scope,
    live: OntologyReplica["liveQuery"],
    writes?: OntologyReplicaWrites,
    open?: OntologyEffects["open"]
): OntologyEffects {
    const returns = compileEffectSchemas(ir).actionReturnSchemas;
    const owned = <A>(work: () => Operation<A>): Operation<A> =>
        // Either scope may end first. Register cancellation before the caller
        // can be interrupted, even when the operation starts synchronously.
        Effect.acquireUseRelease(
            Effect.forkIn(Effect.suspend(work), owner, { startImmediately: true, uninterruptible: false }),
            Fiber.join,
            Fiber.interrupt
        );
    const actions = Object.fromEntries(
        ir.actionTypes.map(({ name }) => {
            const submission = (
                parameters: Record<string, unknown>,
                options?: OntologyReplicaActionOptions
            ) =>
                [
                    {
                        id: options?.idempotencyKey ?? crypto.randomUUID(),
                        name,
                        parameters,
                        replay: options?.replay,
                        timeoutMs: options?.timeoutMs,
                    },
                    { optimistic: (options?.visibility ?? writes?.defaultVisibility) === "optimistic" },
                ] as const;
            const apply: Action<OntologyDefinition["actionTypes"][string]> = (parameters, options) =>
                owned(() =>
                    Effect.gen(function* () {
                        const receipt = yield* replica.actions.apply(...submission(parameters, options));
                        const schema = returns[name];
                        const result = schema
                            ? yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.toEncoded(schema)))(
                                  receipt.result
                              ).pipe(
                                  Effect.mapError(
                                      (cause) =>
                                          new BackendError({
                                              operation: "applyAction.result",
                                              kind: "InvalidResponse",
                                              retryable: false,
                                              message:
                                                  "Committed action result does not match its definition.",
                                              cause: Redacted.make(cause),
                                          })
                                  )
                              )
                            : undefined;
                        return { ...actionResult(receipt), result };
                    })
                );
            apply.enqueue = (parameters, options) =>
                owned(() => {
                    const [request, settings] = submission(parameters, options);
                    return Effect.as(replica.outbox.enqueue(request, settings), request.id);
                });
            apply.resolveParameters = (parameters) =>
                owned(() => replica.actions.resolveParameters(name, parameters));
            apply.validate = (parameters) => owned(() => replica.actions.validate(name, parameters));
            apply.validateDraft = (parameters, options) =>
                owned(() =>
                    replica.actions.validate(name, parameters, {
                        knownParameters: options?.knownParameters ?? [],
                    })
                );
            return [name, apply];
        })
    );
    return {
        replica,
        open:
            open ??
            (() =>
                Effect.fail(
                    new BackendError({
                        operation: "ontology.open",
                        kind: "NotImplemented",
                        retryable: false,
                        message: "Opening a reference requires a hosted ontology client.",
                    })
                )),
        attachments: replica.attachments,
        outbox: replica.outbox,
        actions,
        functions: Object.fromEntries(
            ir.functions.map(({ name, returnType }) => [
                name,
                (parameters: Record<string, unknown>) =>
                    returnType.kind === "stream"
                        ? replica.streamFunction(name, parameters)
                        : owned(() => replica.executeFunction(name, parameters)),
            ])
        ) as OntologyEffects["functions"],
        encrypt: (actionType, parameter, value) =>
            owned(() =>
                replica
                    .encrypt({ actionType, parameter, value })
                    .pipe(Effect.map(({ ciphertext }) => ({ ciphertext })))
            ),
        decrypt: (value, options) =>
            owned(() => Effect.map(replica.decrypt(value, options), (result) => result.value as never)),
        query: ((query: Typed | QueryDocument, settings?: LiveQueryOptions) =>
            owned(() =>
                Effect.gen(function* () {
                    const bound = bindQuerySources(settings);
                    const typed = yield* Effect.try({
                        try: () =>
                            isTypedQuery(query)
                                ? compileQuery(query, { ir: replica.ir, sources: bound.definitions })
                                : undefined,
                        catch: (cause) => classifyBackendFailure("ontology.query", cause),
                    });
                    const data = yield* replica.query(
                        typed?.document ?? (query as QueryDocument),
                        bound.options
                    );
                    return typed ? typed.unwrap(data) : data;
                })
            )) as OntologyEffects["query"],
        liveQuery: ((query: QueryDocument, settings?: LiveQueryOptions) =>
            snapshots(owner, () => live(query, settings))) as OntologyEffects["liveQuery"],
    };
}
