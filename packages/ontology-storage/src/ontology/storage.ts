import { Context, Effect, Layer } from "effect";
import {
    codecError,
    attachmentError,
    configurationError,
    DefinitionMismatch,
    OntologyStorageError,
    queryError,
} from "../errors.js";
import { executeQuery, type QueryReader } from "../query/execute.js";
import { Tables, type TablesService, type Transaction } from "../tables.js";
import { useTransaction } from "../transactionContext.js";
import {
    appendObjects,
    checkedAttachments,
    expireObjects,
    type StoreWrites,
    type Expiration,
} from "./batches.js";
import { validateField, validateObjectQuery } from "./fields.js";
import { compiledModel, type ObjectStore, type StorageModel } from "./model.js";
import type { BlobStorageService } from "../blobs/index.js";
import type { AggregateQuery, AggregateResult, Field, Index, Key, Query, Row } from "../model.js";
import type { TransactionState } from "../transactionContext.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

export interface StorageQueryOptions {
    readonly inputs?: Record<string, unknown>;
    readonly context?: Record<string, unknown>;
}
/** Full ontology projections, or a typed single-object scan without projection. */
export interface StorageQuery {
    (
        document: QueryDocument,
        options?: StorageQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    <A>(object: ObjectStore<A>, scan?: Query): Effect.Effect<Row<A>[], OntologyStorageError>;
}
export interface ReadStorageTransaction {
    readonly metadata?: QueryReader<OntologyStorageError>["metadata"];
    readonly projectRows?: QueryReader<OntologyStorageError>["projectRows"];
    readonly semijoin?: QueryReader<OntologyStorageError>["semijoin"];
    readonly get: <A, K extends Key>(
        object: ObjectStore<A, K>,
        key: NoInfer<K>
    ) => Effect.Effect<A | undefined, OntologyStorageError>;
    readonly query: StorageQuery;
    /** The shared planner requests encoded fields for finite projections. */
    readonly project?: (
        object: ObjectStore<unknown>,
        query: Query,
        columns: readonly string[]
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[], OntologyStorageError>;
    /** Only at a trusted object binding, after validating the source. */
    readonly aggregate?: (
        object: ObjectStore<unknown>,
        query: AggregateQuery
    ) => Effect.Effect<AggregateResult | undefined, OntologyStorageError>;
    /** Optional optimizer capability; no window is applied unless the native read is exact. */
    readonly queryGrouped?: <A>(
        object: ObjectStore<A>,
        partition: Field,
        query: Query
    ) => Effect.Effect<Row<A>[] | undefined, OntologyStorageError>;
}
export interface StorageTransaction extends ReadStorageTransaction {
    /** Request write intent on the first read, including a missing key.
     * Avoids competing shared-lock upgrades on read/modify/write paths. */
    readonly get: <A, K extends Key>(
        object: ObjectStore<A, K>,
        key: NoInfer<K>,
        options?: { readonly forUpdate?: boolean }
    ) => Effect.Effect<A | undefined, OntologyStorageError>;
    /** Insert a batch of new objects. Return the canonical values for publication. */
    readonly append: <A>(
        object: ObjectStore<A>,
        values: readonly NoInfer<A>[]
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[], OntologyStorageError>;
    /** Expire by timestamp, returning the actual keys for change capture. */
    readonly expire: <A>(
        object: ObjectStore<A>,
        request: Expiration
    ) => Effect.Effect<readonly Key[], OntologyStorageError>;
    /** Derive the key from the ontology primary-key property. */
    readonly put: <A>(object: ObjectStore<A>, value: NoInfer<A>) => Effect.Effect<void, OntologyStorageError>;
    /** Explicit deletion; no cache policy or remote deletion is inferred. */
    readonly delete: <A, K extends Key>(
        object: ObjectStore<A, K>,
        key: NoInfer<K>
    ) => Effect.Effect<void, OntologyStorageError>;
    readonly ensureIndex: <A>(
        object: ObjectStore<A>,
        index: Index,
        options?: { readonly automatic?: boolean }
    ) => Effect.Effect<void, OntologyStorageError>;
}
export interface OntologyStorageService extends StorageTransaction {
    /** Any failed object mutation makes this transaction rollback-only, even if caught. */
    readonly transaction: <A, E, R>(
        body: (tx: StorageTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    /** Run in the caller's snapshot, or acquire a read snapshot for the callback.
     * Use withReadTransaction to require a new, independent transaction boundary. */
    readonly read: <A, E, R>(
        body: (tx: ReadStorageTransaction) => Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    readonly withTransaction: <A, E, R>(
        effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
    readonly withReadTransaction: <A, E, R>(
        effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | OntologyStorageError, R>;
}
export class OntologyStorage extends Context.Service<OntologyStorage, OntologyStorageService>()(
    "@party-stack/ontology-storage/OntologyStorage"
) {
    static readonly layer = (model: StorageModel) =>
        Layer.effect(
            OntologyStorage,
            Effect.map(Tables, (tables) => makeOntologyStorage(model, tables))
        );
}
const convert = <A>(direction: "encode" | "decode", f: () => A) =>
    Effect.try({ try: f, catch: (cause) => codecError(direction, cause) });
const checkQuery = (f: () => void) => Effect.try({ try: f, catch: (cause) => queryError("query", cause) });

/** Wrap the ported engine; native transaction ownership stays with its driver. */
export function makeOntologyStorage(
    model: StorageModel,
    tables: TablesService,
    options?: { readonly blobs?: BlobStorageService; readonly writes?: StoreWrites }
): OntologyStorageService {
    const compiled = compiledModel(model);
    const identity = Symbol();
    // One validated binding per service. The token and the rows share the same
    // database snapshot. Neither a different model nor a new owner inherits it.
    let validatedToken: string | undefined;
    const wrap = (tx: Transaction, writable: boolean, mutation: TransactionState["mutation"]) => {
        const guard = Effect.gen(function* () {
            // Every use must reject an escaped transaction handle, even a
            // literal query. A raw migration can also join this transaction.
            const token = tx.changeToken && (yield* tx.changeToken(compiled.stamp));
            if (token !== undefined && token === validatedToken) return;
            const stored = yield* tx.get(compiled.stamp, "definition");
            if (stored && stored.signature !== compiled.signature)
                return yield* new OntologyStorageError({
                    operation: "definition",
                    reason: new DefinitionMismatch({
                        namespace: model.namespace,
                        expected: compiled.signature,
                        actual: stored.signature,
                        message:
                            "Ontology storage definition changed; migrate explicitly before reopening this namespace.",
                    }),
                });
            if (!stored && writable) {
                yield* tx.put(compiled.stamp, "definition", { signature: compiled.signature });
                // The first concurrent writers of two distinct rows must not
                // have to compete to register their table inside their actions.
                if (tx.prepareTables)
                    yield* tx.prepareTables(Array.from(compiled.stores.values(), (store) => store.table));
            }
            // Concurrent effects can interleave inside this transaction. Only
            // remember a token observed on both sides of the actual comparison.
            if (stored && token !== undefined && token === (yield* tx.changeToken!(compiled.stamp)))
                validatedToken = token;
        });
        const store = (object: ObjectStore<unknown>) =>
            Effect.suspend(() => {
                const definition = compiled.stores.get(object);
                return definition
                    ? Effect.succeed(definition)
                    : Effect.fail(
                          configurationError("object", "Object store belongs to another storage model.")
                      );
            });
        const key = (object: ObjectStore<unknown>, input: Key) =>
            Effect.try({
                try: () => compiled.stores.get(object)!.key(input),
                catch: (cause) => queryError(`key:${object.name}`, cause),
            });
        const scan = Effect.fnUntraced(function* <A>(object: ObjectStore<A>, query: Query = {}) {
            const definition = yield* store(object);
            yield* checkQuery(() => validateObjectQuery(compiled.ir, object, query));
            yield* guard;
            const rows = yield* tx.query(definition.table, query);
            return yield* convert("decode", () =>
                rows.map((row) => ({ key: row.key, value: definition.decode(row.value) as A }))
            );
        });

        const project = Effect.fnUntraced(function* (
            object: ObjectStore<unknown>,
            query: Query,
            columns?: readonly string[]
        ) {
            const definition = yield* store(object);
            yield* checkQuery(() => validateObjectQuery(compiled.ir, object, query));
            yield* guard;
            const reader = columns
                ? yield* convert("decode", () => definition.project(columns))
                : definition.table;
            return yield* tx.query(reader, query);
        });
        const projectRows: NonNullable<ReadStorageTransaction["projectRows"]> = Effect.fnUntraced(
            function* (name, scan, fields) {
                const object = model.objects[name];
                if (!object) return yield* queryError("query", "Unknown object type: " + name);
                const definition = yield* store(object);
                yield* checkQuery(() => {
                    validateObjectQuery(compiled.ir, object, scan);
                    for (const field of fields)
                        if ("property" in field)
                            validateField(
                                compiled.ir,
                                object,
                                { _tag: "Field", path: [field.property] },
                                "presence"
                            );
                });
                yield* guard;
                return yield* tx.projectRows!(definition.table, scan, fields);
            }
        );
        const semijoin: NonNullable<ReadStorageTransaction["semijoin"]> = Effect.fnUntraced(
            function* (name, scan, targets) {
                yield* guard;
                const object = model.objects[name];
                if (!object) return yield* queryError("query", "Unknown object type: " + name);
                const root = yield* store(object);
                yield* checkQuery(() => validateObjectQuery(compiled.ir, object, scan));
                const sources = yield* Effect.forEach(
                    targets,
                    Effect.fnUntraced(function* (target) {
                        const other = model.objects[target.objectType];
                        if (!other)
                            return yield* queryError("query", "Unknown object type: " + target.objectType);
                        yield* checkQuery(() => {
                            validateField(compiled.ir, object, { _tag: "Field", path: [target.rootKey] });
                            validateField(compiled.ir, other, { _tag: "Field", path: [target.relatedKey] });
                            validateObjectQuery(compiled.ir, other, { where: target.where });
                        });
                        return { ...target, table: (yield* store(other)).table };
                    })
                );
                const rows = yield* tx.semijoin!(root.table, scan, sources);
                if (rows === undefined) return;
                return yield* convert("decode", () =>
                    rows.map((row) => ({ key: row.key, value: root.decode(row.value) }))
                );
            }
        );
        const aggregate = Effect.fnUntraced(function* (object: ObjectStore<unknown>, query: AggregateQuery) {
            const definition = yield* store(object);
            yield* guard;
            yield* checkQuery(() => validateObjectQuery(compiled.ir, object, { where: query.where }));
            return yield* tx.aggregate!(definition.table, query);
        });
        const blobs = options?.blobs;
        const metadata: ReadStorageTransaction["metadata"] =
            blobs &&
            ((file) =>
                blobs.metadataIn(tx, file.id).pipe(
                    Effect.map((record) => ({
                        name: record?.name ?? undefined,
                        type: record?.type,
                        size: record?.size,
                        dimensions: record?.dimensions ?? undefined,
                    })),
                    Effect.mapError((cause) => attachmentError("attachment.metadata", cause))
                ));
        function query(
            document: QueryDocument,
            options?: StorageQueryOptions
        ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
        function query<A>(
            object: ObjectStore<A>,
            scan?: Query
        ): Effect.Effect<Row<A>[], OntologyStorageError>;
        function query<A>(
            request: QueryDocument | ObjectStore<A>,
            options: StorageQueryOptions | Query = {}
        ) {
            if (!("select" in request)) return scan(request, options as Query);
            return Effect.gen(function* () {
                yield* guard;
                const result = yield* executeQuery(request, {
                    ...(options as StorageQueryOptions),
                    error: (failure) => queryError("query", new Error(failure.message, { cause: failure })),
                    reader: {
                        metadata,
                        ir: compiled.ir,
                        loadSubset: (name, query, columns) =>
                            Effect.gen(function* () {
                                const object = model.objects[name];
                                if (!object)
                                    return yield* queryError("query", `Unknown object type: ${name}`);
                                return yield* project(object, query ?? {}, columns);
                            }),
                        ...(tx.projectRows && { projectRows }),
                        ...(tx.semijoin && { semijoin }),
                        ...(tx.aggregate && {
                            aggregate: (name: string, group: AggregateQuery) => {
                                const object = model.objects[name];
                                return object
                                    ? aggregate(object, group)
                                    : Effect.fail(queryError("query", "Unknown object type: " + name));
                            },
                        }),
                        ...(tx.queryGrouped
                            ? {
                                  loadGroupedSubset: (name: string, partition: Field, query: Query) =>
                                      Effect.gen(function* () {
                                          const object = model.objects[name];
                                          if (!object)
                                              return yield* queryError(
                                                  "query",
                                                  `Unknown object type: ${name}`
                                              );
                                          yield* checkQuery(() => {
                                              validateObjectQuery(compiled.ir, object, query);
                                              validateField(compiled.ir, object, partition);
                                          });
                                          const definition = yield* store(object);
                                          return yield* tx.queryGrouped!(definition.table, partition, query);
                                      }),
                              }
                            : {}),
                    },
                });
                return result.value;
            });
        }
        const binding = Effect.fnUntraced(function* (object: ObjectStore<unknown>) {
            const definition = yield* store(object);
            yield* guard;
            return {
                namespace: model.namespace,
                ir: compiled.ir,
                object,
                store: definition,
                tx,
                blobs: options?.blobs,
                writes: options?.writes,
            };
        });
        const api: StorageTransaction = {
            metadata,
            append: (object, values) =>
                mutation(Effect.flatMap(binding(object), (b) => appendObjects(b, values))),
            expire: (object, request) =>
                mutation(Effect.flatMap(binding(object), (b) => expireObjects(b, request))),
            get: Effect.fnUntraced(function* <A, K extends Key>(
                object: ObjectStore<A, K>,
                input: K,
                options?: { readonly forUpdate?: boolean }
            ) {
                const definition = yield* store(object);
                yield* guard;
                const value = yield* tx.get(definition.table, yield* key(object, input), options);
                return value === undefined
                    ? undefined
                    : ((yield* convert("decode", () => definition.decode(value))) as A);
            }),
            query,
            project,
            ...(tx.projectRows && { projectRows }),
            ...(tx.semijoin && { semijoin }),
            ...(tx.aggregate && { aggregate }),
            ...(tx.queryGrouped
                ? {
                      queryGrouped: <A>(
                          object: ObjectStore<A>,
                          partition: Field,
                          query: Query
                      ): Effect.Effect<Row<A>[] | undefined, OntologyStorageError> =>
                          Effect.gen(function* () {
                              const definition = yield* store(object);
                              yield* checkQuery(() => {
                                  validateObjectQuery(compiled.ir, object, query);
                                  validateField(compiled.ir, object, partition);
                              });
                              yield* guard;
                              const rows = yield* tx.queryGrouped!(definition.table, partition, query);
                              return rows === undefined
                                  ? undefined
                                  : yield* convert("decode", () =>
                                        rows.map((row) => ({
                                            key: row.key,
                                            value: definition.decode(row.value) as A,
                                        }))
                                    );
                          }),
                  }
                : {}),
            put: Effect.fnUntraced(function* <A>(object: ObjectStore<A>, value: A) {
                const definition = yield* store(object);
                const encoded = yield* convert("encode", () => definition.encode(value));
                const primaryKey = encoded[object.definition.primaryKey];
                if (typeof primaryKey !== "string" && typeof primaryKey !== "number")
                    return yield* Effect.fail(
                        codecError("encode", new TypeError(`Invalid primary key for ${object.name}.`))
                    );
                const input = yield* key(object, primaryKey);
                yield* guard;
                if (options?.blobs && definition.hasAttachments)
                    yield* options.blobs
                        .in(tx)
                        .retain(
                            JSON.stringify(["object", model.namespace, definition.owner, input]),
                            yield* checkedAttachments(options.blobs, tx, compiled.ir, object.name, encoded),
                            { bytes: false }
                        )
                        .pipe(Effect.mapError((cause) => attachmentError("attachment.retain", cause)));
                yield* tx.put(definition.table, input, encoded);
            }, mutation),
            delete: Effect.fnUntraced(function* <A, K extends Key>(object: ObjectStore<A, K>, input: K) {
                const definition = yield* store(object);
                yield* guard;
                const selected = yield* key(object, input);
                if (options?.blobs && definition.hasAttachments)
                    yield* options.blobs
                        .in(tx)
                        .release(JSON.stringify(["object", model.namespace, definition.owner, selected]))
                        .pipe(Effect.mapError((cause) => attachmentError("attachment.release", cause)));
                yield* tx.delete(definition.table, selected);
            }, mutation),
            ensureIndex: Effect.fnUntraced(function* <A>(
                object: ObjectStore<A>,
                index: Index,
                settings?: { readonly automatic?: boolean }
            ) {
                const definition = yield* store(object);
                yield* checkQuery(() =>
                    validateField(compiled.ir, object, index.field, index.size ? "size" : index.multiEntry)
                );
                yield* guard;
                yield* tx.ensureIndex(definition.table, index, settings);
            }, mutation),
        };
        return { api, guard };
    };
    const operation = <A, E, R>(
        writable: boolean,
        body: (tx: StorageTransaction) => Effect.Effect<A, E, R>,
        opening = false
    ) =>
        useTransaction(tables, writable, (state) =>
            Effect.suspend(() => {
                let tx = state.bindings.get(identity) as ReturnType<typeof wrap> | undefined;
                if (!tx) {
                    tx = wrap(state.tx, state.writable, state.mutation);
                    state.bindings.set(identity, tx);
                }
                // Opening a storage transaction binds the whole model, even if the
                // caller only initializes its journal or has no object types yet.
                return opening ? Effect.andThen(tx.guard, () => body(tx.api)) : body(tx.api);
            })
        );
    const run = <A, E, R>(writable: boolean, body: (tx: StorageTransaction) => Effect.Effect<A, E, R>) =>
        writable
            ? tables.transaction(() => operation(true, body, true))
            : tables.read(() => operation(false, body, true));
    function query(
        document: QueryDocument,
        options?: StorageQueryOptions
    ): Effect.Effect<Record<string, unknown>, OntologyStorageError>;
    function query<A>(object: ObjectStore<A>, scan?: Query): Effect.Effect<Row<A>[], OntologyStorageError>;
    function query<A>(request: QueryDocument | ObjectStore<A>, options: StorageQueryOptions | Query = {}) {
        return "select" in request
            ? operation(false, (tx) => tx.query(request, options as StorageQueryOptions))
            : operation(false, (tx) => tx.query(request, options as Query));
    }
    return {
        get: (object, key, options) => operation(!!options?.forUpdate, (tx) => tx.get(object, key, options)),
        query,
        append: (object, values) => operation(true, (tx) => tx.append(object, values)),
        expire: (object, request) => operation(true, (tx) => tx.expire(object, request)),
        put: (object, value) => operation(true, (tx) => tx.put(object, value)),
        delete: (object, key) => operation(true, (tx) => tx.delete(object, key)),
        ensureIndex: (object, index, settings) =>
            operation(true, (tx) => tx.ensureIndex(object, index, settings)),
        transaction: (body) => run(true, body),
        read: (body) => operation(false, body, true),
        withTransaction: (effect) => run(true, () => effect),
        withReadTransaction: (effect) => run(false, () => effect),
    };
}
