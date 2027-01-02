import { BackendError } from "@party-stack/ontology-backend";
import { executeAction } from "@party-stack/ontology-backend/actions";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { compileQuery, isTypedQuery, type AnyTypedQuery } from "@party-stack/ontology-spec/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Fiber, Semaphore } from "effect";
import type { OntologyMutatorRegistry, OntologyMutatorTx, OntologyReadTx } from "../live/mutators/types.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { ActionMutatorRegistry } from "@party-stack/ontology-backend/actions";
import type {
    FunctionReader,
    OwnedReadTransaction,
    OwnedTransaction,
} from "@party-stack/ontology-backend/owned";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

type ExpressionReplay = NonNullable<ActionRequest["replay"]>;

const failure = (cause: unknown) =>
    cause instanceof BackendError
        ? cause
        : new BackendError({
              operation: "mutator",
              kind: "Internal",
              message: cause instanceof Error ? cause.message : "Transaction execution failed.",
              retryable: false,
              cause,
          });

/** An action has one transaction and may reuse its reads until a write.
 * A function opens a fresh snapshot per query and never reuses older reads. */
export const withTransactionReads = <A, E, R>(
    ir: OntologyIR,
    tx: OwnedReadTransaction | FunctionReader,
    context: Record<string, unknown>,
    body: (
        read: OntologyReadTx,
        mutate: <B>(work: Effect.Effect<B, BackendError>) => Promise<B>
    ) => Effect.Effect<A, E, R>
) =>
    Effect.scoped(
        Effect.gen(function* () {
            const services = yield* Effect.context<never>();
            const scope = yield* Effect.scope;
            const gate = yield* Semaphore.make(1);
            const cache = new Map<string, unknown>();
            const codec = Table.make({ name: "mutator-reads" });
            const cached = <B>(key: unknown, work: Effect.Effect<B, BackendError>) =>
                Effect.suspend(() => {
                    if ("snapshot" in tx) return work;
                    const encoded = codec.encode(key);
                    return cache.has(encoded)
                        ? Effect.succeed(cache.get(encoded) as B)
                        : Effect.tap(work, (value) => Effect.sync(() => cache.set(encoded, value)));
                });
            const clear = Effect.sync(() => cache.clear());
            yield* Effect.addFinalizer(() => clear);
            // Serialize concurrent SDK calls, so a read cannot put an old value back
            // into the cache after a write and a multi-root query sees one snapshot.
            const run = <B>(work: Effect.Effect<B, BackendError>) =>
                Effect.runPromiseWith(services)(
                    Effect.suspend(() =>
                        scope.state._tag === "Closed"
                            ? Effect.fail(failure("Transaction scope is closed."))
                            : Effect.flatMap(Effect.forkIn(gate.withPermits(1)(work), scope), Fiber.join)
                    )
                );
            const reader = {
                ir,
                loadSubset: (type: string, query?: Parameters<OwnedReadTransaction["loadSubset"]>[1]) =>
                    cached(
                        ["query", type, query],
                        Effect.suspend(() => tx.loadSubset(type, query))
                    ),
                loadGroupedSubset: "snapshot" in tx ? undefined : tx.loadGroupedSubset?.bind(tx),
            };
            const read: OntologyReadTx = {
                get: (type, key) =>
                    run(
                        cached(
                            ["get", type, key],
                            Effect.suspend(() => tx.get(type, key))
                        )
                    ),
                query: (async (
                    query: QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
                    options?: { inputs?: Record<string, unknown> }
                ) => {
                    const { document, unwrap } = isTypedQuery(query)
                        ? compileQuery(query, { ir })
                        : { document: query as QueryDocument, unwrap: (v: unknown) => v };
                    const execute = (source: typeof reader | (OwnedReadTransaction & { ir: OntologyIR })) =>
                        executeQuery(document, {
                            reader: source,
                            context,
                            inputs: options?.inputs,
                            inputDefinitions: document.inputs,
                        });
                    const result = await run(
                        "snapshot" in tx
                            ? tx.snapshot((active) => execute({ ...active, ir }))
                            : execute(reader)
                    );
                    return unwrap(result.value);
                }) as OntologyReadTx["query"],
            };
            return yield* body(read, (work) => run(Effect.ensuring(work, clear)));
        })
    );

/** Portable action logic and replay live below the SDK's Promise facade. */
export const actionMutators = (
    ir: OntologyIR,
    registry: OntologyMutatorRegistry = {}
): ActionMutatorRegistry =>
    Object.fromEntries(
        Object.entries(registry).map(([name, handler]) => [
            name,
            (tx, request, context) =>
                withTransactionReads(ir, tx, context ?? {}, (read, runMutation) => {
                    const mutate = new Proxy(
                        {},
                        {
                            get: (_target, type: string) => {
                                const definition = ir.objectTypes.find((t) => t.name === type);
                                if (!definition) throw failure(`Unknown object type "${type}".`);
                                const requireObject = (key: string | number) =>
                                    tx.get(type, key).pipe(
                                        Effect.flatMap((value) =>
                                            value
                                                ? Effect.void
                                                : Effect.fail(
                                                      new BackendError({
                                                          operation: "mutator",
                                                          kind: "NotFound",
                                                          retryable: false,
                                                          message: "Object is unavailable.",
                                                      })
                                                  )
                                        )
                                    );
                                return {
                                    create: (value: Record<string, unknown>) =>
                                        runMutation(
                                            Effect.gen(function* () {
                                                const key = value[definition.primaryKey];
                                                if (typeof key !== "string" && typeof key !== "number")
                                                    return yield* failure(
                                                        "Created object requires its primary key."
                                                    );
                                                if (yield* tx.get(type, key))
                                                    return yield* new BackendError({
                                                        operation: "mutator.create",
                                                        kind: "Conflict",
                                                        retryable: false,
                                                        message: "Object already exists.",
                                                    });
                                                yield* tx.put(type, value);
                                            })
                                        ),
                                    update: (
                                        key: string | number,
                                        changes:
                                            | Record<string, unknown>
                                            | { path: string[]; value: unknown }[]
                                    ) =>
                                        runMutation(
                                            requireObject(key).pipe(
                                                Effect.andThen(
                                                    tx.patch(
                                                        type,
                                                        key,
                                                        Array.isArray(changes)
                                                            ? changes
                                                            : Object.entries(changes).map(
                                                                  ([property, value]) => ({
                                                                      path: [property],
                                                                      value,
                                                                  })
                                                              )
                                                    )
                                                )
                                            )
                                        ),
                                    delete: (key: string | number) =>
                                        runMutation(
                                            requireObject(key).pipe(Effect.andThen(tx.delete(type, key)))
                                        ),
                                };
                            },
                        }
                    ) as OntologyMutatorTx["mutate"];
                    return Effect.tryPromise({
                        try: () =>
                            Promise.resolve(
                                handler({ tx: { ...read, mutate }, args: request.parameters, context })
                            ),
                        catch: failure,
                    });
                }),
        ])
    );

export const executeTransactionMutator = Effect.fn("Ontology.executeMutator")(function* (options: {
    readonly ir: OntologyIR;
    readonly tx: OwnedTransaction;
    readonly name: string;
    readonly parameters: Record<string, unknown>;
    readonly operationId: string;
    readonly replay?: ExpressionReplay;
    readonly resolveOnly?: boolean;
    readonly context?: Record<string, unknown>;
    readonly mutators?: OntologyMutatorRegistry;
}) {
    return yield* executeAction({
        ir: options.ir,
        tx: options.tx,
        request: {
            id: options.operationId,
            name: options.name,
            parameters: options.parameters,
            replay: options.replay,
        },
        context: options.context,
        resolveOnly: options.resolveOnly,
        mutators: actionMutators(options.ir, options.mutators),
    }).pipe(Effect.map((execution) => execution.result));
});
