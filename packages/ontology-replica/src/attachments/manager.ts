import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import {
    byteSource,
    validByteRange,
    byteRangeSize,
    blobSpans,
    hasBlobBytes,
    type ByteRange,
    byteChunks,
    collectByteBlob,
    scopedByteSource,
    type BlobStorageService,
    type BlobRecord,
    type ByteInput,
    type ByteSource,
} from "@party-stack/ontology-storage/blobs";
import { Effect, Exit, Fiber, RcMap, Scope, Semaphore, Stream, Queue } from "effect";
import { measureBlobDimensions, isMovie, movieDimensions } from "./dimensions.js";
import type { BlobReadOptions, BlobMetadataOptions, PartialBlobMetadata } from "./types.js";

export interface BlobManagerService {
    readonly storage: BlobStorageService;
    readonly stage: (id: string, input: ByteInput) => Effect.Effect<void, BackendError>;
    readonly bindRemoteId: (id: string, remoteId: string) => Effect.Effect<void, BackendError>;
    readonly open: (
        id: string,
        options?: BlobReadOptions
    ) => Effect.Effect<ByteSource, BackendError, Scope.Scope>;
    readonly read: (id: string, options?: BlobReadOptions) => Effect.Effect<Blob, BackendError>;
    readonly metadata: (
        id: string,
        options?: BlobMetadataOptions
    ) => Effect.Effect<PartialBlobMetadata & { id: string }, BackendError>;
}
export interface BlobManagerOptions {
    readonly gcTime?: number;
    readonly budget?: { readonly maxBytes?: number; readonly targetBytes?: number };
    readonly sweepIntervalMs?: number;
    readonly remote: {
        readonly read: (
            id: string,
            options?: BlobReadOptions
        ) => Effect.Effect<ByteInput, BackendError, Scope.Scope>;
        readonly metadata?: (
            id: string,
            options?: BlobMetadataOptions
        ) => Effect.Effect<PartialBlobMetadata, BackendError>;
    };
}
const failure = (cause: unknown) => classifyBackendFailure("attachment.storage", cause);
const boundary = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.mapError(failure));
const pickMetadata = (record: BlobRecord | undefined): PartialBlobMetadata =>
    record ? { size: record.size, type: record.type, name: record.name, dimensions: record.dimensions } : {};
const awaitAbort = (signal: AbortSignal) =>
    Effect.callback<never>((resume) => {
        const abort = () => resume(Effect.interrupt);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        return Effect.sync(() => signal.removeEventListener("abort", abort));
    });
const abortable = (stream: Stream.Stream<Uint8Array, unknown>, signal?: AbortSignal) =>
    signal
        ? Stream.unwrap(
              Effect.suspend(() =>
                  signal.aborted
                      ? Effect.interrupt
                      : Effect.succeed(stream.pipe(Stream.interruptWhen(awaitAbort(signal))))
              )
          )
        : stream;

/** Native acquisition and IO. The host scope joins all reads, writes and maintenance;
 * only the outer application client converts these Effects to Promises.
 */
export const makeBlobManagerFromStorage = Effect.fn("BlobManager.make")(function* (
    options: BlobManagerOptions & { readonly storage: BlobStorageService }
): Effect.fn.Return<BlobManagerService, BackendError, Scope.Scope> {
    const owner = yield* Scope.fork(yield* Effect.scope);
    const gcTime = options.gcTime ?? Infinity;
    if (Number.isNaN(gcTime) || gcTime < 0)
        return yield* new BackendError({
            operation: "attachment.configure",
            kind: "InvalidConfiguration",
            message: "Blob cache GC time must be non-negative.",
            retryable: false,
        });
    return yield* Scope.provide(
        Effect.gen(function* () {
            let closed = false;
            yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                    closed = true;
                })
            );
            const cachePressure = yield* Queue.sliding<void>(1);
            yield* Effect.addFinalizer(() => Queue.shutdown(cachePressure));
            const nativeStorage = options.storage;
            const wakePressure =
                options.budget?.maxBytes === undefined
                    ? Effect.void
                    : Queue.offer(cachePressure, undefined).pipe(Effect.asVoid);
            const storage: BlobStorageService = {
                ...nativeStorage,
                stage: (id, input) => nativeStorage.stage(id, input).pipe(Effect.tap(() => wakePressure)),
                cache: (id, input) => nativeStorage.cache(id, input).pipe(Effect.tap(() => wakePressure)),
                cacheRange: (id, range, input) =>
                    nativeStorage.cacheRange(id, range, input).pipe(Effect.tap(() => wakePressure)),
            };
            const owned = <A, R>(work: Effect.Effect<A, BackendError, R>) =>
                Effect.suspend(() =>
                    closed
                        ? Effect.fail(
                              new BackendError({
                                  operation: "attachment.lifecycle",
                                  kind: "InvalidRequest",
                                  message: "Blob manager is closed.",
                                  retryable: false,
                              })
                          )
                        : Effect.acquireUseRelease(Effect.forkIn(work, owner), Fiber.join, Fiber.interrupt)
                );
            const reads = yield* RcMap.make({ lookup: () => Semaphore.make(1) });
            const collect =
                gcTime === Infinity && options.budget?.maxBytes === undefined
                    ? Effect.void
                    : boundary(
                          storage.collectGarbage({
                              olderThanMs: gcTime === Infinity ? Number.MAX_SAFE_INTEGER : gcTime,
                              ...options.budget,
                          })
                      ).pipe(Effect.asVoid);
            const maintain = boundary(storage.recover).pipe(
                Effect.andThen(collect),
                Effect.catch((error) => Effect.logWarning("Blob maintenance failed", { kind: error.kind }))
            );
            yield* Effect.forkScoped(
                Effect.gen(function* () {
                    yield* maintain;
                    if (gcTime === Infinity && options.budget?.maxBytes === undefined) return;
                    yield* Effect.forever(
                        Effect.raceFirst(
                            Queue.take(cachePressure),
                            Effect.sleep(
                                options.sweepIntervalMs ??
                                    (Number.isFinite(gcTime) ? Math.max(10, gcTime) : 60_000)
                            )
                        ).pipe(Effect.andThen(maintain))
                    );
                })
            );
            const ownedStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
                Stream.unwrap(
                    Effect.gen(function* () {
                        if (closed)
                            return yield* new BackendError({
                                operation: "attachment.lifecycle",
                                kind: "InvalidRequest",
                                message: "Blob manager is closed.",
                                retryable: false,
                            });
                        const scope = yield* Scope.fork(owner);
                        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
                        const queue = yield* Scope.provide(Stream.toQueue(stream, { capacity: 2 }), scope);
                        return Stream.fromQueue(queue);
                    })
                );
            const localSource = Effect.fnUntraced(function* (
                id: string,
                settings?: BlobReadOptions
            ): Effect.fn.Return<ByteSource, BackendError> {
                const record = yield* boundary(storage.metadata(id));
                return {
                    size: byteRangeSize(record?.size, settings?.range),
                    totalSize: settings?.range ? record?.size : undefined,
                    type: record?.type ?? "application/octet-stream",
                    name: record?.name ?? undefined,
                    stream: abortable(
                        ownedStream(
                            Stream.unwrap(
                                Effect.gen(function* () {
                                    const local = yield* boundary(storage.readScoped(id, settings?.range));
                                    if (local) return local.stream;
                                    if (record?.state === "staged")
                                        return yield* new BackendError({
                                            operation: "attachment.read",
                                            kind: "NotFound",
                                            message: "Staged attachment bytes are unavailable.",
                                            retryable: false,
                                        });
                                    return (yield* source(id, settings)).stream;
                                })
                            )
                        ),
                        settings?.signal
                    ),
                };
            });
            // Only publish a completed span. Bounded broadcast backpressures the upstream
            // stream on both the consumer and storage. A cancelled write follows the same
            // abandonment protocol as full downloads.
            const download = Effect.fnUntraced(function* (
                id: string,
                record: BlobRecord | undefined,
                settings?: BlobReadOptions
            ) {
                const remote = byteSource(yield* options.remote.read(record?.remoteId ?? id, settings));
                const range = settings?.range;
                if (
                    range &&
                    remote.size !== undefined &&
                    (remote.size > (range.length ?? Infinity) ||
                        ((record?.size ?? remote.totalSize) !== undefined &&
                            remote.size !== byteRangeSize(record?.size ?? remote.totalSize, range)))
                )
                    return yield* new BackendError({
                        operation: "attachment.read",
                        kind: "InvalidResponse",
                        message: "Inconsistent attachment slice length.",
                        retryable: false,
                    });
                const [cache, reader] = yield* Stream.broadcastN(byteChunks(remote), { n: 2, capacity: 2 });
                const value = { ...remote, stream: cache };
                const writing = yield* Effect.forkScoped(
                    boundary(
                        range
                            ? storage.cacheRange(record?.id ?? id, range, value)
                            : storage.cache(record?.id ?? id, value)
                    )
                );
                // A failed writer may stop pulling its branch before the producer
                // finishes. Surface that failure even when the broadcast is full.
                const delivered = Stream.concat(
                    reader.pipe(Stream.interruptWhen(Fiber.join(writing).pipe(Effect.andThen(Effect.never)))),
                    Stream.fromEffect(Fiber.join(writing)).pipe(Stream.drain)
                );
                return { ...remote, stream: delivered };
            });
            const openSpan = Effect.fnUntraced(function* (
                id: string,
                range: ByteRange,
                settings?: BlobReadOptions
            ) {
                const cached = yield* boundary(storage.readScoped(id, range));
                if (cached) return cached;
                const record = yield* boundary(storage.metadata(id));
                return yield* download(id, record, { ...settings, range });
            });
            const source = Effect.fnUntraced(function* (
                id: string,
                settings?: BlobReadOptions
            ): Effect.fn.Return<ByteSource, BackendError, Scope.Scope> {
                const record = yield* boundary(storage.metadata(id));
                if (settings?.range && !validByteRange(settings.range))
                    return yield* new BackendError({
                        operation: "attachment.read",
                        kind: "InvalidRequest",
                        message: "Invalid byte range.",
                        retryable: false,
                    });
                if (record?.byteKey) return yield* localSource(id, settings);
                if (record?.state === "staged")
                    return yield* new BackendError({
                        operation: "attachment.read",
                        kind: "NotFound",
                        message: "Staged blob bytes are unavailable locally.",
                        retryable: false,
                    });
                const scope = yield* Scope.fork(yield* Effect.scope);
                return yield* Scope.provide(
                    Effect.gen(function* () {
                        const signal = settings?.signal;
                        if (signal) {
                            yield* Effect.acquireRelease(
                                Effect.sync(() => {
                                    const abort = () => {
                                        Effect.runFork(Scope.close(scope, Exit.void));
                                    };
                                    signal.addEventListener("abort", abort, { once: true });
                                    if (signal.aborted) abort();
                                    return () => signal.removeEventListener("abort", abort);
                                }),
                                (remove) => Effect.sync(remove)
                            );
                            if (signal.aborted) return yield* Effect.interrupt;
                        }
                        const lock = yield* RcMap.get(reads, record?.id ?? id);
                        yield* Effect.acquireRelease(lock.take(1), () => lock.release(1));
                        // Replan after acquiring the per-file lock. A competing read may
                        // have filled part or all of the interval while this one waited.
                        const current = yield* boundary(storage.metadata(id));
                        const range = settings?.range;
                        const spans = blobSpans(current ?? {}, range);
                        let opened: ByteSource;
                        if (
                            current?.byteKey ||
                            (range && !spans.length) ||
                            (hasBlobBytes(current) && !spans.length)
                        ) {
                            const cached = yield* boundary(storage.readScoped(id, range));
                            opened = cached ?? (yield* download(id, current, settings));
                        } else if (!range && !current?.parts?.length) {
                            opened = yield* download(id, current, settings);
                        } else {
                            const first = spans[0]!;
                            const head = yield* openSpan(
                                id,
                                { offset: first.offset, length: first.length },
                                settings
                            );
                            const tail = Stream.fromIterable(spans.slice(1)).pipe(
                                Stream.flatMap(({ offset, length }) =>
                                    Stream.unwrap(
                                        openSpan(id, { offset, length }, settings).pipe(
                                            Effect.map((part) => part.stream)
                                        )
                                    )
                                )
                            );
                            opened = {
                                ...head,
                                size: spans.length === 1 ? head.size : byteRangeSize(current?.size, range),
                                totalSize: current?.size ?? head.totalSize,
                                stream: Stream.concat(head.stream, tail),
                            };
                        }
                        const queue = yield* Stream.toQueue(opened.stream, { capacity: 2 });
                        let consumed = false;
                        return {
                            ...opened,
                            stream: Stream.suspend(() => {
                                if (consumed)
                                    return Stream.unwrap(
                                        source(id, settings).pipe(Effect.map((local) => local.stream))
                                    );
                                consumed = true;
                                return abortable(Stream.fromQueue(queue), signal).pipe(
                                    Stream.ensuring(Scope.close(scope, Exit.void))
                                );
                            }),
                        };
                    }),
                    scope
                ).pipe(
                    Effect.onExit((exit) =>
                        Exit.isFailure(exit) ? Scope.close(scope, Exit.void) : Effect.void
                    )
                );
            });
            const acquireSource = (id: string, settings?: BlobReadOptions) =>
                scopedByteSource(source(id, settings), owner);
            const read = (id: string, settings?: BlobReadOptions) =>
                Effect.scoped(
                    Effect.flatMap(acquireSource(id, settings), (source) => boundary(collectByteBlob(source)))
                );
            const dimensions = Effect.fnUntraced(function* (
                id: string,
                record: BlobRecord | undefined,
                settings: BlobMetadataOptions,
                local: boolean
            ) {
                const get = Effect.fnUntraced(function* (offset: number, length: number) {
                    if (!local) return yield* read(id, { ...settings, range: { offset, length } });
                    if (!record) return;
                    // Use even a short cached prefix if it is enough to decode the header.
                    if (!record.byteKey) {
                        let cursor = offset;
                        for (const span of blobSpans(record, { offset, length })) {
                            if (!span.part) break;
                            cursor += span.length!;
                        }
                        length = cursor - offset;
                        if (!length) return;
                    }
                    return yield* Effect.scoped(
                        Effect.gen(function* () {
                            const part = yield* boundary(storage.readScoped(id, { offset, length }));
                            if (part) return yield* boundary(collectByteBlob(part));
                        })
                    );
                });
                const type =
                    record?.type ?? (settings.meta?.attachment as { type?: string } | undefined)?.type;
                if (isMovie(type))
                    return yield* movieDimensions((offset, length) =>
                        get(offset, length).pipe(
                            Effect.flatMap((blob) =>
                                blob
                                    ? Effect.promise(async () => new Uint8Array(await blob.arrayBuffer()))
                                    : Effect.succeed(undefined)
                            )
                        )
                    );
                for (const length of [4096, 65536, 1048576]) {
                    const prefix = yield* get(0, length);
                    if (!prefix) return;
                    const measured = yield* Effect.tryPromise(() => measureBlobDimensions(prefix)).pipe(
                        Effect.option
                    );
                    if (measured._tag === "Some") return measured.value;
                    if (prefix.size < length) break;
                }
            });
            const metadata = Effect.fnUntraced(function* (id: string, settings: BlobMetadataOptions = {}) {
                const select = settings.select ?? ["size", "type", "name"];
                let record = yield* boundary(storage.metadata(id));
                const missing = () => select.filter((field) => record?.[field] === undefined);
                if (missing().includes("dimensions") && (record?.byteKey || record?.parts)) {
                    const found = yield* dimensions(id, record, settings, true);
                    if (found) record = yield* boundary(storage.updateMetadata(id, { dimensions: found }));
                }
                if (
                    missing().length &&
                    !hasBlobBytes(record) &&
                    record?.state !== "staged" &&
                    options.remote.metadata
                ) {
                    const remote = yield* Effect.result(
                        options.remote.metadata(record?.remoteId ?? id, { ...settings, select: missing() })
                    );
                    if (remote._tag === "Success")
                        record = yield* boundary(storage.updateMetadata(id, remote.success));
                    else if (remote.failure.kind !== "NotImplemented") return yield* remote.failure;
                }
                if (missing().includes("dimensions")) {
                    const found = yield* dimensions(id, record, settings, false);
                    if (
                        found ||
                        isMovie(
                            record?.type ?? (settings.meta?.attachment as { type?: string } | undefined)?.type
                        )
                    )
                        record = yield* boundary(storage.updateMetadata(id, { dimensions: found ?? null }));
                }
                // A range read may have learned the total size and content type.
                // Avoid buffering a whole file just to discover an absent name.
                if (missing().length) record = yield* boundary(storage.metadata(id));
                if (hasBlobBytes(record) && missing().length === 1 && missing()[0] === "name")
                    record = yield* boundary(storage.updateMetadata(id, { name: null }));
                if (missing().length) {
                    const blob = yield* read(id, settings);
                    const patch: PartialBlobMetadata = {
                        size: blob.size,
                        type: blob.type,
                        name: "name" in blob && typeof blob.name === "string" ? blob.name : null,
                    };
                    if (missing().includes("dimensions"))
                        patch.dimensions = yield* Effect.tryPromise(() => measureBlobDimensions(blob)).pipe(
                            Effect.catch(() => Effect.succeed(null))
                        );
                    record = yield* boundary(storage.updateMetadata(id, patch));
                }
                return { id, ...pickMetadata(record) };
            });
            return {
                storage,
                stage: (id, input) => owned(boundary(storage.stage(id, input))),
                bindRemoteId: (id, remoteId) => owned(boundary(storage.bindRemoteId(id, remoteId))),
                open: (id, settings) => owned(acquireSource(id, settings)),
                read: (id, settings) => owned(read(id, settings)),
                metadata: (id, settings) => owned(metadata(id, settings)),
            } satisfies BlobManagerService;
        }),
        owner
    );
});
