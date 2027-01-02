import { probeDimensions } from "./dimensions.js";
export { probeDimensions, measureBlobDimensions, isMovie } from "./dimensions.js";
import { blobSpans, hasBlobBytes, trimPlan, unionRanges } from "./ranges.js";
export { blobSpans, hasBlobBytes };
import * as q from "@party-stack/ontology-spec/query/ir";
import { Clock, Context, Effect, Exit, Layer, Schema, Stream } from "effect";
import { Table, eq, ne, field, lte, and, or, inArray, type Cursor, type Row } from "../model.js";
import { cursorOf } from "../query/evaluate.js";
import { Tables, type TablesService, type ReadTransaction, type Transaction } from "../tables.js";
import { tableUsage } from "../usage.js";
import {
    byteSource,
    sliceByteSource,
    byteRangeSize,
    validByteRange,
    type ByteRange,
    byteChunks,
    collectByteBlob,
    type ByteInput,
    type ByteSource,
} from "./bytes.js";
import {
    BlobBytes,
    BlobRecordSchema,
    BlobMetadataSchema,
    blobFailure,
    type BlobBytesService,
    type BlobMetadata,
    type BlobRecord,
    type BlobStorageError,
} from "./model.js";
import type { OntologyStorageError } from "../errors.js";
import type { Scope } from "effect";

export * from "./model.js";
export * from "./bytes.js";
export { exclusiveOwnerLiveness } from "./owners.js";
export {
    attachmentCheckFields,
    attachmentConstraintFailure,
    collectAttachments,
    collectActionAttachments,
    collectObjectAttachments,
} from "./attachments.js";
export type { AttachmentReference } from "./attachments.js";
type Failure = BlobStorageError | OntologyStorageError;
type BlobTarget = string | { readonly id: string; readonly range?: ByteRange };
export interface BlobRoots {
    readonly owner: string;
    readonly ids: readonly BlobTarget[];
    readonly bytes?: boolean;
    readonly group?: string;
}
interface Root {
    owner: string;
    blob: string;
    /** A whole-file root wins over all bounded requests. */
    bytes: boolean;
    ranges?: readonly ByteRange[];
    group?: string;
    process?: string;
}
export interface BlobRetentionTransaction {
    /** Replace a page of distinct owners in one transaction. An empty id list releases that owner. */
    readonly retainMany: (changes: readonly BlobRoots[]) => Effect.Effect<void, Failure>;
    /** Replace this owner's durable roots in the same transaction as its outbox entry. */
    readonly retain: (
        owner: string,
        ids: readonly BlobTarget[],
        options?: { readonly bytes?: boolean; readonly group?: string }
    ) => Effect.Effect<void, Failure>;
    /** Validate transferred bytes in the transaction that accepts responsibility for them. */
    readonly requireBytes: (ids: readonly BlobTarget[]) => Effect.Effect<void, Failure>;
    readonly bindRemoteId: (id: string, remoteId?: string) => Effect.Effect<void, Failure>;
    readonly releaseGroup: (group: string) => Effect.Effect<void, Failure>;
    readonly release: (owner: string) => Effect.Effect<void, Failure>;
}
export interface BlobStorageService {
    readonly usage: Effect.Effect<number, Failure>;
    readonly in: (tx: Transaction) => BlobRetentionTransaction;
    /** Protect the requested bytes through the initial fill and the consumer’s lifetime. */
    readonly hold: (id: string, range?: ByteRange) => Effect.Effect<void, Failure, Scope.Scope>;
    readonly authoritative: boolean;
    readonly metadataIn: (tx: ReadTransaction, id: string) => Effect.Effect<BlobRecord | undefined, Failure>;
    readonly metadata: (id: string) => Effect.Effect<BlobRecord | undefined, Failure>;
    readonly records: (
        query?: import("../model.js").Query
    ) => Effect.Effect<import("../model.js").Row<BlobRecord>[], Failure>;
    readonly stage: (id: string, value: ByteInput) => Effect.Effect<void, Failure>;
    /** Complete a new upload and protect it from collection in one commit. */
    readonly stageScoped: (id: string, value: ByteInput) => Effect.Effect<void, Failure, Scope.Scope>;
    readonly cache: (id: string, value: ByteInput) => Effect.Effect<void, Failure>;
    /** Publish a previously missing interval only after the byte store consumes through EOF. */
    readonly cacheRange: (id: string, range: ByteRange, value: ByteInput) => Effect.Effect<void, Failure>;
    /** File-backed content is valid within the caller's scope; consume streams before it closes. */
    readonly readScoped: (
        id: string,
        range?: ByteRange
    ) => Effect.Effect<ByteSource | undefined, Failure, Scope.Scope>;
    /** Materialized local read; safe to consume after this call completes. The caller handles misses. */
    readonly read: (id: string) => Effect.Effect<Blob | undefined, Failure>;
    readonly updateMetadata: (id: string, value: BlobMetadata) => Effect.Effect<BlobRecord, Failure>;
    readonly bindRemoteId: (id: string, remoteId?: string) => Effect.Effect<void, Failure>;
    readonly collectGarbage: (options: {
        readonly maxBytes?: number;
        readonly targetBytes?: number;
        readonly olderThanMs: number;
        /** Unreferenced identities and sole local copies expire after this grace period. */
        readonly orphanGraceMs?: number;
        readonly limit?: number;
    }) => Effect.Effect<number, Failure>;
    /** Retry detached generations and abandoned writes; unknown live owners are left alone. */
    readonly recover: Effect.Effect<void, Failure>;
}
export class BlobStorage extends Context.Service<BlobStorage, BlobStorageService>()(
    "@party-stack/ontology-storage/blobs/BlobStorage"
) {
    static readonly layer = (
        namespace: string,
        options?: Omit<BlobStorageOptions, "namespace" | "tables" | "bytes">
    ) =>
        Layer.effect(
            BlobStorage,
            Effect.gen(function* () {
                return yield* makeBlobStorage({
                    ...options,
                    namespace,
                    tables: yield* Tables,
                    bytes: yield* BlobBytes,
                });
            })
        );
}
export interface BlobStorageOptions {
    readonly namespace: string;
    readonly tables: TablesService;
    readonly bytes: BlobBytesService;
    /** Attachment byte retention only, defaulting to cache. Authoritative bytes
     * are collectible only when their identity is unreferenced; replica caches
     * can also evict downloadable copies while keeping the attachment identity.
     */
    readonly attachmentBytesRetentionMode?: "cache" | "authoritative";
    readonly registerOwner?: (owner: string) => Effect.Effect<void, Failure, Scope.Scope>;
    readonly isOwnerAlive?: (owner: string) => Effect.Effect<boolean, Failure>;
}

/** Metadata and roots use Tables; external IO never holds a database transaction open. */
export const makeBlobStorage = Effect.fn("BlobStorage.open")(function* (
    options: BlobStorageOptions
): Effect.fn.Return<BlobStorageService, Failure, Scope.Scope> {
    const { bytes, tables } = options;
    const owner = crypto.randomUUID();
    if (Boolean(options.registerOwner) !== Boolean(options.isOwnerAlive))
        return yield* blobFailure(
            "InvalidValue",
            "Owner registration and liveness must be supplied together."
        );
    if (options.registerOwner) yield* options.registerOwner(owner);
    const name = (suffix: string) => JSON.stringify(["ontology", options.namespace, "blobs", suffix]);
    const records = Table.make({
        name: name("metadata"),
        codec: {
            encode: Schema.encodeSync(BlobRecordSchema),
            decode: Schema.decodeUnknownSync(BlobRecordSchema),
        },
    });
    const usage = tableUsage({
        tables: () => [records] as Table<unknown>[],
        size: (_table, value) => {
            const record = value as BlobRecord;
            return record.byteKey ? (record.size ?? 0) : (record.partialBytes ?? 0);
        },
    });
    const roots = Table.make<Root>({ name: name("roots") });
    const writes = Table.make<{ id: string; byteKey: string; owner: string }>({ name: name("writes") });
    const deletions = Table.make<{ byteKey: string }>({ name: name("deletions") });
    yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            yield* tx.ensureIndex(records, { name: "remoteId", field: field("remoteId") });
            yield* tx.ensureIndex(records, { name: "accessed", field: field("lastAccessedAt") });
            yield* tx.ensureIndex(records, { name: "unreferenced", field: field("unreferencedAt") });
            yield* tx.ensureIndex(roots, { name: "owner", field: field("owner") });
            yield* tx.ensureIndex(roots, { name: "blob", field: field("blob") });
            yield* tx.ensureIndex(roots, { name: "process", field: field("process") });
            yield* tx.ensureIndex(roots, { name: "group", field: field("group") });
        })
    );
    const find = Effect.fnUntraced(function* (tx: ReadTransaction, id: string) {
        return (
            (yield* tx.get(records, id)) ??
            (yield* tx.query(records, { where: eq(field("remoteId"), id), limit: 1 }))[0]?.value
        );
    });
    const rooted = (tx: ReadTransaction, id: string) =>
        Effect.map(tx.query(roots, { where: eq(field("blob"), id), limit: 1 }), (rows) => rows.length > 0);
    const refreshRetention = Effect.fnUntraced(function* (tx: Transaction, id: string) {
        const record = yield* tx.get(records, id);
        if (!record) return;
        const references = yield* tx.query(roots, { where: eq(field("blob"), id), limit: 1 });
        const byteReferences = yield* tx.query(roots, {
            where: and(eq(field("blob"), id), eq(field("bytes"), true)),
            limit: 1,
        });
        const unreferencedAt = references.length
            ? undefined
            : (record.unreferencedAt ?? (yield* Clock.currentTimeMillis));
        const bytesRetained = byteReferences.length > 0;
        if (record.unreferencedAt !== unreferencedAt || record.bytesRetained !== bytesRetained)
            yield* tx.put(records, id, { ...record, unreferencedAt, bytesRetained });
    });
    const discardParts = Effect.fnUntraced(function* (tx: Transaction, record: BlobRecord) {
        for (const { byteKey } of record.parts ?? []) yield* tx.put(deletions, byteKey, { byteKey });
    });
    const bindRemoteId = Effect.fnUntraced(function* (tx: Transaction, id: string, remote?: string) {
        const record = yield* find(tx, id);
        if (!record) return yield* blobFailure("NotFound", "Cannot bind a missing blob.");
        const remoteId = remote ?? record.remoteId ?? id;
        if (!remoteId) return yield* blobFailure("InvalidValue", "A remote blob handle needs an ID.");
        if (record.writing) return yield* blobFailure("Busy", "Blob staging has not completed.");
        if (record.remoteId && record.remoteId !== remoteId)
            return yield* blobFailure("Conflict", "Blob ID is already bound to another remote ID.");
        const other = yield* find(tx, remoteId);
        if (other && other.id !== record.id) {
            // A concurrent read may have cached the remote identity before the receipt arrived.
            // Merge that placeholder, but never coalesce two independently staged identities.
            if (other.id !== remoteId || other.state === "staged" || other.writing)
                return yield* blobFailure("Conflict", "Remote blob ID is already bound.");
            const inherited = yield* tx.query(roots, { where: eq(field("blob"), other.id) });
            if (
                (record.byteKey || record.parts) &&
                (other.byteKey || other.parts) &&
                inherited.some((row) => row.value.process !== undefined)
            )
                return yield* blobFailure("Busy", "Remote cached bytes are being read.");
            for (const row of inherited) {
                yield* tx.delete(roots, row.key);
                const rootKey = JSON.stringify([row.value.owner, record.id]);
                const existing = yield* tx.get(roots, rootKey);
                yield* tx.put(roots, rootKey, {
                    ...row.value,
                    blob: record.id,
                    bytes: row.value.bytes || existing?.bytes === true,
                    ranges:
                        row.value.bytes || existing?.bytes || !(row.value.ranges || existing?.ranges)
                            ? undefined
                            : unionRanges([...(row.value.ranges ?? []), ...(existing?.ranges ?? [])]),
                });
            }
            if (other.byteKey && record.byteKey)
                yield* tx.put(deletions, other.byteKey, { byteKey: other.byteKey });
            if (record.byteKey || record.parts) yield* discardParts(tx, other);
            if (other.byteKey && record.parts) {
                if (record.bytesRetained) return yield* blobFailure("Busy", "Cached bytes are in use.");
                yield* discardParts(tx, record);
            }
            yield* tx.delete(records, other.id);
        }
        yield* tx.put(records, record.id, {
            ...record,
            rangesTrimmed: undefined,
            byteKey: record.byteKey ?? other?.byteKey,
            parts: record.byteKey || other?.byteKey ? undefined : (record.parts ?? other?.parts),
            partialBytes:
                record.byteKey || other?.byteKey ? undefined : (record.partialBytes ?? other?.partialBytes),
            size: record.byteKey ? record.size : other?.byteKey ? other.size : (record.size ?? other?.size),
            type: record.type ?? other?.type,
            name: record.name ?? other?.name,
            dimensions: record.dimensions ?? other?.dimensions,
            remoteId,
            state: "persisted",
            updatedAt: yield* Clock.currentTimeMillis,
        });
        yield* refreshRetention(tx, record.id);
    });
    const empty = (id: string, now: number): BlobRecord => ({
        id,
        remoteId: id,
        state: "cached",
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: now,
        unreferencedAt: now,
        bytesRetained: false,
    });
    const byField = Effect.fnUntraced(function* <A>(
        tx: ReadTransaction,
        table: Table<A>,
        name: string,
        keys: readonly string[]
    ) {
        const rows: Row<A>[] = [];
        for (let offset = 0; offset < keys.length; offset += 128) {
            const page = keys.slice(offset, offset + 128);
            const where = page.length === 1 ? eq(field(name), page[0]!) : inArray(field(name), page);
            for (const row of yield* tx.query(table, { where })) rows.push(row);
        }
        return rows;
    });
    // One surviving owner per id suffices. Prefer a native partitioned limit
    // so a shared logo pinned by many rows never has to cross the SQL bridge.
    const witnesses = Effect.fnUntraced(function* (
        tx: ReadTransaction,
        ids: readonly string[],
        bytes: boolean
    ) {
        const found = new Set<string>();
        for (let offset = 0; offset < ids.length; offset += 128) {
            const page = ids.slice(offset, offset + 128);
            const blob = field("blob");
            const predicate = page.length === 1 ? eq(blob, page[0]!) : inArray(blob, page);
            const where = bytes ? and(predicate, eq(field("bytes"), true)) : predicate;
            const grouped =
                page.length > 1 && tx.queryGrouped
                    ? yield* tx.queryGrouped(roots, blob, { where, limit: 1 })
                    : undefined;
            const refs =
                grouped ?? (yield* tx.query(roots, { where, limit: page.length === 1 ? 1 : undefined }));
            for (const row of refs) found.add(row.value.blob);
        }
        return found;
    });
    // Changes in a page share aliases and often the same remote handles. Resolve each id and owner
    // once. Validate the complete request before changing any roots, even if a caller catches errors.
    const replaceRoots = Effect.fnUntraced(function* (
        tx: Transaction,
        update: readonly BlobRoots[] | { releaseGroup: string },
        process?: string
    ) {
        const changes = "releaseGroup" in update ? [] : update;
        if (!changes.length && !("releaseGroup" in update)) return;
        const owners = new Set<string>();
        const requested = new Set<string>();
        for (const { owner, ids } of changes) {
            if (owners.has(owner))
                return yield* blobFailure("InvalidValue", "A batch may update each owner only once.");
            owners.add(owner);
            for (const target of ids) {
                const id = typeof target === "string" ? target : target.id;
                if (typeof target !== "string" && target.range && !validByteRange(target.range))
                    return yield* blobFailure("InvalidValue", "Invalid attachment byte range.");
                if (!id) return yield* blobFailure("InvalidValue", "A blob handle needs an ID.");
                requested.add(id);
            }
        }
        const now = yield* Clock.currentTimeMillis;
        const previous =
            "releaseGroup" in update
                ? yield* tx.query(roots, { where: eq(field("group"), update.releaseGroup) })
                : yield* byField(tx, roots, "owner", [...owners]);
        if (!previous.length && !requested.size) return;
        const recordIds = new Set(requested);
        for (const { value } of previous) recordIds.add(value.blob);
        const current = new Map(
            (yield* tx.getMany(records, [...recordIds])).map((row) => [row.value.id, row.value])
        );
        const missing = [...requested].filter((id) => !current.has(id));
        const aliases = new Map<string, string>();
        for (const { value } of yield* byField(tx, records, "remoteId", missing)) {
            current.set(value.id, value);
            if (value.remoteId && !aliases.has(value.remoteId)) aliases.set(value.remoteId, value.id);
        }
        for (const id of requested) {
            const record = current.get(aliases.get(id) ?? id);
            if (options.attachmentBytesRetentionMode === "authoritative" && !record?.byteKey)
                return yield* blobFailure("NotFound", "Authoritative attachment bytes are unavailable.");
            if (record?.writing && !process)
                return yield* blobFailure("Busy", "Blob staging has not completed.");
            if (record?.state === "staged" && !record.byteKey)
                return yield* blobFailure("NotFound", "Staged bytes are unavailable.");
        }
        const prior = new Map(previous.map((row) => [row.key, row.value]));
        const writes: Row<Root>[] = [];
        const touched = new Set<string>();
        const known = new Set<string>();
        const pinned = new Set<string>();
        const lostBytes = new Set<string>();
        const invalidate = new Set<string>();
        for (const { owner, ids, bytes: retain = true, group } of changes) {
            const targets = new Map<string, ByteRange[] | null>();
            for (const target of ids) {
                const id = typeof target === "string" ? target : target.id;
                const range = typeof target === "string" ? undefined : target.range;
                const blob = aliases.get(id) ?? id;
                if (!retain || !range || (!range.offset && range.length === undefined))
                    targets.set(blob, null);
                else if (targets.get(blob) !== null) {
                    const ranges = targets.get(blob) ?? [];
                    ranges.push(range);
                    targets.set(blob, ranges);
                }
            }
            for (const [blob, selection] of targets) {
                const ranges = selection ? unionRanges(selection) : undefined;
                const bytes = retain && !ranges;
                const key = JSON.stringify([owner, blob]);
                const old = prior.get(key);
                prior.delete(key);
                known.add(blob);
                if (bytes) pinned.add(blob);
                if (
                    old &&
                    old.bytes === bytes &&
                    (old.ranges === ranges || JSON.stringify(old.ranges) === JSON.stringify(ranges)) &&
                    old.group === group &&
                    old.process === process &&
                    current.has(blob)
                )
                    continue;
                if (old?.bytes && !bytes) lostBytes.add(blob);
                if (old?.ranges) invalidate.add(blob);
                writes.push({ key, value: { owner, blob, bytes, ranges, group, process } });
                touched.add(blob);
            }
        }
        for (const { blob, bytes, ranges } of prior.values()) {
            if (ranges) invalidate.add(blob);
            touched.add(blob);
            if (bytes) lostBytes.add(blob);
        }
        if (!touched.size) return;
        if (prior.size) {
            if (tx.deleteMany) yield* tx.deleteMany(roots, [...prior.keys()]);
            else for (const key of prior.keys()) yield* tx.delete(roots, key);
        }
        if (writes.length) yield* tx.putMany(roots, writes);
        // Positive evidence is already in the input. Consult other owners only after a
        // removal or downgrade, preserving reader pins and outbox roots outside this page.
        const unknown = [...touched].filter((id) => !known.has(id));
        const unpinned = [...lostBytes].filter((id) => !pinned.has(id));
        const remaining = yield* witnesses(tx, unknown, false);
        const retained = yield* witnesses(tx, unpinned, true);
        const metadata: Row<BlobRecord>[] = [];
        for (const id of touched) {
            const old = current.get(id);
            if (!old && !known.has(id)) continue;
            const record = old ?? empty(id, now);
            const bytesRetained =
                pinned.has(id) || (lostBytes.has(id) ? retained.has(id) : record.bytesRetained);
            const unreferencedAt =
                known.has(id) || remaining.has(id) ? undefined : (record.unreferencedAt ?? now);
            const rangesTrimmed = invalidate.has(id) ? undefined : record.rangesTrimmed;
            if (
                !old ||
                record.rangesTrimmed !== rangesTrimmed ||
                record.bytesRetained !== bytesRetained ||
                record.unreferencedAt !== unreferencedAt
            )
                metadata.push({
                    key: id,
                    value: { ...record, bytesRetained, unreferencedAt, rangesTrimmed },
                });
        }
        if (metadata.length) yield* tx.putMany(records, metadata);
    });
    const release = (tx: Transaction, owner: string) => replaceRoots(tx, [{ owner, ids: [] }]);
    const retention = (tx: Transaction): BlobRetentionTransaction => ({
        retainMany: (changes) => replaceRoots(tx, changes),
        requireBytes: Effect.fnUntraced(function* (ids: readonly BlobTarget[]) {
            for (const id of new Set(ids))
                if (
                    !hasBlobBytes(
                        yield* find(tx, typeof id === "string" ? id : id.id),
                        typeof id === "string" ? undefined : id.range
                    )
                )
                    return yield* blobFailure(
                        "NotFound",
                        "Required staged attachment bytes are unavailable."
                    );
        }),
        release: (rootOwner) => release(tx, rootOwner),
        releaseGroup: (group) => replaceRoots(tx, { releaseGroup: group }),
        bindRemoteId: (id, remoteId) => bindRemoteId(tx, id, remoteId),
        retain: (owner, ids, settings) =>
            replaceRoots(tx, [{ owner, ids, bytes: settings?.bytes, group: settings?.group }]),
    });
    const io = <A>(work: Effect.Effect<A, unknown>) =>
        work.pipe(Effect.mapError((cause) => blobFailure("Bytes", "Blob byte storage failed.", cause)));
    const drain = Effect.fn("BlobStorage.deleteDetached")(function* () {
        // The key is never reused. Concurrent collectors may delete it repeatedly.
        for (const { key, value } of yield* tables.query(deletions, { limit: 100 })) {
            yield* io(bytes.delete(value.byteKey));
            yield* tables.delete(deletions, key);
        }
    });
    const abandon = (token: string) =>
        tables.transaction((tx) =>
            Effect.gen(function* () {
                const pending = yield* tx.get(writes, token);
                if (!pending) return;
                const record = yield* tx.get(records, pending.id);
                if (record?.writing === token)
                    yield* tx.put(records, record.id, { ...record, writing: undefined });
                yield* tx.put(deletions, pending.byteKey, { byteKey: pending.byteKey });
                yield* tx.delete(writes, token);
            })
        );
    const write = Effect.fn("BlobStorage.write")(function* (
        id: string,
        input: ByteInput,
        state: "staged" | "cached",
        range?: ByteRange,
        hold?: string
    ) {
        if (!id) return yield* blobFailure("InvalidValue", "A blob handle needs an ID.");
        const value = byteSource(input);
        if (
            range &&
            (!validByteRange(range) ||
                (value.totalSize !== undefined &&
                    (!Number.isSafeInteger(value.totalSize) || value.totalSize < 0)))
        )
            return yield* blobFailure("InvalidValue", "Invalid byte range.");
        if (value.size !== undefined && (!Number.isSafeInteger(value.size) || value.size < 0))
            return yield* blobFailure("InvalidValue", "Invalid attachment size.");
        let size = 0;
        let finished = false;
        // Common PNG, GIF and JPEG headers fit here. Retain just the
        // first probe while streaming to avoid a second object-store read.
        const prefix =
            state === "staged" &&
            options.attachmentBytesRetentionMode === "authoritative" &&
            /^(image|video)\//.test(value.type)
                ? new Uint8Array(4096)
                : undefined;
        const content: ByteSource = {
            ...value,
            stream: Stream.concat(
                byteChunks(value).pipe(
                    Stream.mapEffect((chunk) =>
                        Effect.gen(function* () {
                            if (prefix && size < prefix.length)
                                prefix.set(chunk.subarray(0, prefix.length - size), size);
                            size += chunk.length;
                            if (
                                !Number.isSafeInteger(size) ||
                                (value.size !== undefined && size > value.size)
                            )
                                return yield* blobFailure(
                                    "InvalidValue",
                                    "Attachment exceeds its declared size."
                                );
                            return chunk;
                        })
                    )
                ),
                Stream.fromEffect(
                    Effect.gen(function* () {
                        if (value.size !== undefined && size !== value.size)
                            return yield* blobFailure(
                                "InvalidValue",
                                "Attachment ended before its declared size."
                            );
                        finished = true;
                    })
                ).pipe(Stream.drain)
            ),
        };
        const token = crypto.randomUUID();
        const byteKey = `party-stack:blob:${token}`;
        // Byte stores cancel and settle IO before returning. Only the metadata handoff is uninterruptible.
        yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
                yield* tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const now = yield* Clock.currentTimeMillis;
                        const previous = yield* find(tx, id);
                        if (range && (previous?.byteKey || previous?.state === "staged"))
                            return yield* blobFailure(
                                "Conflict",
                                "Cannot append a range to a complete attachment."
                            );
                        if (
                            !range &&
                            previous?.parts &&
                            previous.bytesRetained &&
                            (yield* tx.query(roots, { where: eq(field("blob"), previous.id) })).some(
                                (row) => row.value.process !== undefined
                            )
                        )
                            return yield* blobFailure("Busy", "Cached extents are in use.");
                        if (previous?.writing)
                            return yield* blobFailure("Busy", "Another blob write is in progress.");
                        if (
                            previous &&
                            (yield* rooted(tx, previous.id)) &&
                            (state === "staged" || previous.byteKey)
                        )
                            return yield* blobFailure(
                                "Conflict",
                                "Referenced blob bytes cannot be replaced."
                            );
                        const record: BlobRecord = previous ?? {
                            ...empty(id, now),
                            remoteId: state === "cached" ? id : undefined,
                            state,
                        };
                        yield* tx.put(records, record.id, { ...record, writing: token });
                        yield* tx.put(writes, token, { id: record.id, byteKey, owner });
                    })
                );
                yield* Effect.gen(function* () {
                    yield* restore(io(bytes.write(byteKey, content)));
                    if (!finished)
                        return yield* blobFailure("Bytes", "Byte store did not consume the complete stream.");
                    // Retain verified metadata with the immutable generation. Queries
                    // and writes must never perform filesystem IO inside a transaction.
                    const dimensions = prefix
                        ? yield* restore(
                              probeDimensions(
                                  value.type,
                                  Effect.fnUntraced(function* (offset, length) {
                                      if (offset >= size) return;
                                      length = Math.min(length, size - offset);
                                      if (offset + length <= prefix.length)
                                          return new Blob([prefix.subarray(offset, offset + length)]);
                                      const part = yield* io(
                                          bytes.readRange
                                              ? bytes.readRange(byteKey, { offset, length })
                                              : bytes.read(byteKey)
                                      );
                                      if (!part) return;
                                      return yield* io(
                                          collectByteBlob(
                                              bytes.readRange ? part : sliceByteSource(part, offset, length),
                                              length
                                          )
                                      );
                                  })
                              )
                          )
                        : undefined;
                    yield* tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const pending = yield* tx.get(writes, token);
                            const record = pending ? yield* tx.get(records, pending.id) : undefined;
                            if (!record || record.writing !== token)
                                return yield* blobFailure("Conflict", "Blob write was superseded.");
                            const now = yield* Clock.currentTimeMillis;
                            if (range) {
                                const offset = range.offset ?? 0;
                                const end = offset + size;
                                // Empty reads past EOF prove only an upper bound. Never count
                                // their offset as the size of a file with an unknown length.
                                const observedEnd =
                                    (size > 0 ||
                                        offset === 0 ||
                                        record.parts?.some((p) => p.offset + p.length === offset)) &&
                                    (range.length === undefined || size < range.length)
                                        ? end
                                        : undefined;
                                const total = value.totalSize ?? record.size ?? observedEnd;
                                if (
                                    !Number.isSafeInteger(end) ||
                                    size > (range.length ?? Infinity) ||
                                    (total !== undefined &&
                                        (size !== byteRangeSize(total, range) ||
                                            (record.size !== undefined && total !== record.size))) ||
                                    (record.parts ?? []).some(
                                        (p) =>
                                            p.offset + p.length > (total ?? Infinity) ||
                                            (size && p.offset < end && offset < p.offset + p.length)
                                    )
                                )
                                    return yield* blobFailure("Conflict", "Inconsistent attachment range.");
                                const parts = [...(record.parts ?? [])];
                                if (size) parts.push({ offset, length: size, byteKey });
                                else yield* tx.put(deletions, byteKey, { byteKey });
                                parts.sort((a, b) => a.offset - b.offset);
                                yield* tx.put(records, record.id, {
                                    ...record,
                                    writing: undefined,
                                    rangesTrimmed: undefined,
                                    parts: parts.length ? parts : undefined,
                                    // Zero is a verified empty interval. A missing entry
                                    // has never successfully opened a provider read.
                                    partialBytes: (record.partialBytes ?? 0) + size,
                                    size: total,
                                    type: record.type ?? value.type,
                                    name: record.name ?? value.name,
                                    updatedAt: now,
                                    lastAccessedAt: now,
                                });
                                yield* tx.delete(writes, token);
                                return;
                            }
                            yield* discardParts(tx, record);
                            if (record.byteKey)
                                yield* tx.put(deletions, record.byteKey, { byteKey: record.byteKey });
                            yield* tx.put(records, record.id, {
                                ...record,
                                byteKey,
                                rangesTrimmed: undefined,
                                parts: undefined,
                                partialBytes: undefined,
                                writing: undefined,
                                state,
                                size,
                                dimensions: state === "staged" ? dimensions : record.dimensions,
                                type: value.type || (state === "cached" ? (record.type ?? "") : ""),
                                name:
                                    state === "cached" && record.name !== undefined
                                        ? record.name
                                        : "name" in value && typeof value.name === "string"
                                          ? value.name
                                          : null,
                                updatedAt: now,
                                lastAccessedAt: now,
                            });
                            if (hold) yield* replaceRoots(tx, [{ owner: hold, ids: [id] }], owner);
                            yield* tx.delete(writes, token);
                        })
                    );
                }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : abandon(token))));
            })
        );
    });
    const recover = Effect.gen(function* () {
        if (options.isOwnerAlive)
            for (const { key, value } of yield* tables.query(writes)) {
                if (!(yield* options.isOwnerAlive(value.owner))) yield* abandon(String(key));
            }
        if (options.isOwnerAlive)
            for (const row of yield* tables.query(roots, { where: ne(field("process"), undefined) })) {
                if (row.value.process && !(yield* options.isOwnerAlive(row.value.process)))
                    yield* tables.transaction((tx) => release(tx, row.value.owner));
            }
        yield* drain();
    }).pipe(Effect.withSpan("BlobStorage.recover"));
    const byteRoots = (tx: ReadTransaction, id: string) =>
        tx.query(roots, {
            where: and(eq(field("blob"), id), or(eq(field("bytes"), true), ne(field("ranges"), undefined))),
        });
    type Trim = { record: BlobRecord; ranges: ByteRange[]; plan: ReturnType<typeof trimPlan> };
    const publishTrim = Effect.fnUntraced(function* (
        tx: Transaction,
        record: BlobRecord,
        plan: Trim["plan"],
        copied: NonNullable<BlobRecord["parts"]>
    ) {
        for (const byteKey of plan.drop) yield* tx.put(deletions, byteKey, { byteKey });
        const parts = [...plan.keep, ...copied].sort((a, b) => a.offset - b.offset);
        yield* tx.put(records, record.id, {
            ...record,
            byteKey: undefined,
            parts: parts.length ? parts : undefined,
            partialBytes: parts.reduce((sum, part) => sum + part.length, 0),
            rangesTrimmed: true,
        });
    });
    // A cut through an immutable file needs a short copy. Protect the original as
    // a reader, journal the new keys for crash recovery and do all IO outside SQL.
    const trim = Effect.fnUntraced(function* ({ record, ranges, plan }: Trim) {
        const id = record.id;
        const reader = `trim:${owner}:${crypto.randomUUID()}`;
        const copies = plan.copy.map(({ source, offset, length }) => {
            const token = crypto.randomUUID();
            return { token, source, part: { offset, length, byteKey: `party-stack:blob:${token}` } };
        });
        const check = Effect.fnUntraced(function* (tx: Transaction) {
            const current = yield* tx.get(records, id);
            if (
                !current ||
                current.writing ||
                current.state === "staged" ||
                !current.remoteId ||
                current.size !== record.size ||
                current.byteKey !== record.byteKey ||
                JSON.stringify(current.parts) !== JSON.stringify(record.parts)
            )
                return;
            const refs = yield* byteRoots(tx, id);
            if (refs.some(({ value }) => value.bytes && value.owner !== reader)) return;
            const demand = unionRanges(refs.flatMap(({ value }) => value.ranges ?? []));
            if (JSON.stringify(demand) !== JSON.stringify(ranges)) return;
            return current;
        });
        const acquired = yield* Effect.acquireRelease(
            tables.transaction((tx) =>
                Effect.gen(function* () {
                    if (!(yield* check(tx))) return false;
                    yield* replaceRoots(tx, [{ owner: reader, ids: [id] }], owner);
                    for (const { token, part } of copies)
                        yield* tx.put(writes, token, { id, byteKey: part.byteKey, owner });
                    return true;
                })
            ),
            (active) =>
                active
                    ? tables
                          .transaction((tx) =>
                              Effect.gen(function* () {
                                  for (const { token, part } of copies) {
                                      if (!(yield* tx.get(writes, token))) continue;
                                      yield* tx.put(deletions, part.byteKey, { byteKey: part.byteKey });
                                      yield* tx.delete(writes, token);
                                  }
                                  yield* release(tx, reader);
                              })
                          )
                          .pipe(Effect.orDie)
                    : Effect.void
        );
        if (!acquired) return false;
        for (const { source, part } of copies) {
            const offset = part.offset - source.offset;
            const value = yield* io(
                bytes.readRange
                    ? bytes.readRange(source.byteKey, { offset, length: part.length })
                    : bytes.read(source.byteKey)
            );
            if (!value) return false;
            const input = bytes.readRange ? value : sliceByteSource(value, offset, part.length);
            let size = 0;
            yield* io(
                bytes.write(part.byteKey, {
                    ...input,
                    size: part.length,
                    stream: input.stream.pipe(
                        Stream.map((chunk) => {
                            size += chunk.length;
                            return chunk;
                        })
                    ),
                })
            );
            if (size !== part.length) return yield* blobFailure("Bytes", "Incomplete attachment cache copy.");
        }
        return yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                // A new reader or a change in coverage or demand leaves the old file intact.
                const current = yield* check(tx);
                if (!current) return false;
                yield* publishTrim(
                    tx,
                    current,
                    plan,
                    copies.map((c) => c.part)
                );
                for (const { token } of copies) yield* tx.delete(writes, token);
                return true;
            })
        );
    });
    const gcBudget = Table.make<{ reclaiming: boolean }>({ name: name("cache-budget") });
    let orphanCursor: Cursor | undefined;
    const service: BlobStorageService = {
        usage: tables.read(usage.total),
        in: retention,
        hold: Effect.fnUntraced(function* (id: string, range?: ByteRange) {
            const reader = `demand:${owner}:${crypto.randomUUID()}`;
            yield* Effect.acquireRelease(
                tables.transaction((tx) =>
                    replaceRoots(tx, [{ owner: reader, ids: [{ id, range }] }], owner)
                ),
                () => tables.transaction((tx) => release(tx, reader)).pipe(Effect.orDie)
            );
        }),
        authoritative: options.attachmentBytesRetentionMode === "authoritative",
        metadataIn: find,
        metadata: (id) => tables.read((tx) => find(tx, id)),
        records: (query) => tables.query(records, query),
        stage: (id, value) => write(id, value, "staged"),
        stageScoped: Effect.fnUntraced(function* (id: string, value: ByteInput) {
            const hold = "demand:" + owner + ":" + crypto.randomUUID();
            yield* Effect.addFinalizer(() =>
                tables.transaction((tx) => release(tx, hold)).pipe(Effect.orDie)
            );
            yield* write(id, value, "staged", undefined, hold);
        }),
        cache: (id, value) => write(id, value, "cached"),
        cacheRange: (id, range, value) => write(id, value, "cached", range),
        readScoped: Effect.fn("BlobStorage.readScoped")(function* (id: string, range?: ByteRange) {
            const offset = range?.offset ?? 0;
            if (range && !validByteRange(range))
                return yield* blobFailure("InvalidValue", "Invalid attachment byte range.");
            const acquired = yield* Effect.acquireRelease(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const record = yield* find(tx, id);
                        if (!record) return undefined;
                        if (record.writing)
                            return yield* blobFailure("Busy", "Blob staging has not completed.");
                        const rootOwner = `reader:${owner}:${crypto.randomUUID()}`;
                        yield* tx.put(roots, JSON.stringify([rootOwner, record.id]), {
                            owner: rootOwner,
                            blob: record.id,
                            process: owner,
                            bytes: true,
                        });
                        yield* tx.put(records, record.id, {
                            ...record,
                            bytesRetained: true,
                            unreferencedAt: undefined,
                            lastAccessedAt: yield* Clock.currentTimeMillis,
                        });
                        return { record, rootOwner };
                    })
                ),
                (acquired) =>
                    acquired
                        ? tables.transaction((tx) => release(tx, acquired.rootOwner)).pipe(Effect.orDie)
                        : Effect.void
            );
            return yield* Effect.gen(function* () {
                if (!acquired) return undefined;
                if (!acquired.record.byteKey) {
                    const record = acquired.record;
                    if (record.partialBytes === undefined) return undefined;
                    const spans = blobSpans(record, range);
                    if (spans.some((span) => !span.part)) return undefined;
                    const readPart = Effect.fnUntraced(function* (span: (typeof spans)[number]) {
                        const part = span.part!;
                        const start = span.offset - part.offset;
                        const native = span.length !== part.length && bytes.readRange;
                        const file = yield* io(
                            native
                                ? native(part.byteKey, { offset: start, length: span.length! })
                                : bytes.read(part.byteKey)
                        );
                        if (file)
                            return native || span.length === part.length
                                ? file
                                : sliceByteSource(file, start, span.length);
                        yield* tables.transaction((tx) =>
                            Effect.gen(function* () {
                                const current = yield* tx.get(records, record.id);
                                if (!current?.parts?.some((p) => p.byteKey === part.byteKey)) return;
                                const parts = current.parts.filter((p) => p.byteKey !== part.byteKey);
                                yield* tx.put(records, current.id, {
                                    ...current,
                                    parts: parts.length ? parts : undefined,
                                    partialBytes: parts.length
                                        ? current.partialBytes! - part.length
                                        : undefined,
                                });
                                yield* tx.put(deletions, part.byteKey, { byteKey: part.byteKey });
                            })
                        );
                        return undefined;
                    });
                    const first = spans[0] && (yield* readPart(spans[0]));
                    if (spans.length && !first) return undefined;
                    const rest = Stream.fromIterable(spans.slice(1)).pipe(
                        Stream.flatMap((span) =>
                            Stream.unwrap(
                                Effect.gen(function* () {
                                    const file = yield* readPart(span);
                                    if (!file)
                                        return yield* blobFailure("NotFound", "A cached extent disappeared.");
                                    return file.stream;
                                })
                            )
                        )
                    );
                    return {
                        size: spans.reduce((n, span) => n + span.length!, 0),
                        totalSize: record.size,
                        type: record.type ?? "application/octet-stream",
                        name: record.name ?? undefined,
                        stream: first ? Stream.concat(first.stream, rest) : Stream.empty,
                    };
                }
                const { byteKey, size, type, name } = acquired.record;
                // Clamp against the same generation protected by the reader root. Never
                // ask a provider for a zero-length or out-of-bounds slice.
                const count = byteRangeSize(size, range);
                if (range && count === 0)
                    return {
                        stream: Stream.empty,
                        size: 0,
                        type: type ?? "application/octet-stream",
                        name: name ?? undefined,
                    };
                const native =
                    range && count !== undefined && (offset > 0 || count !== size) && bytes.readRange;
                const value = yield* io(
                    native ? native(byteKey, { offset, length: count }) : bytes.read(byteKey)
                );
                if (value) {
                    const source = range && !native ? sliceByteSource(value, offset, range.length) : value;
                    return {
                        ...source,
                        size: count ?? source.size,
                        totalSize: range ? size : undefined,
                        type: type ?? source.type,
                        name: name ?? source.name,
                    };
                }
                // A byte store can lose cache files independently. Detach only
                // the generation we read, preserving the identity and its roots.
                yield* tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const record = yield* tx.get(records, acquired.record.id);
                        if (!record || record.byteKey !== acquired.record.byteKey) return;
                        yield* tx.put(records, record.id, { ...record, byteKey: undefined });
                        yield* tx.put(deletions, acquired.record.byteKey!, {
                            byteKey: acquired.record.byteKey!,
                        });
                    })
                );
                return undefined;
            });
        }),
        read: (id) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const blob = yield* service.readScoped(id);
                    if (!blob) return undefined;
                    return yield* io(collectByteBlob(blob));
                })
            ).pipe(Effect.withSpan("BlobStorage.read")),
        updateMetadata: Effect.fnUntraced(function* (id: string, input: BlobMetadata) {
            const metadata = yield* Schema.decodeUnknownEffect(BlobMetadataSchema)(input).pipe(
                Effect.mapError((cause) => blobFailure("InvalidValue", "Invalid blob metadata.", cause))
            );
            return yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    const previous = yield* find(tx, id);
                    if (
                        metadata.size !== undefined &&
                        previous?.size === undefined &&
                        previous?.parts?.some((part) => part.offset + part.length > metadata.size!)
                    )
                        return yield* blobFailure("Conflict", "Attachment metadata excludes cached bytes.");
                    const record = {
                        ...(previous ?? empty(id, now)),
                        ...metadata,
                        // The cached body's measured length is authoritative for its
                        // immutable generation, regardless of provider metadata hints.
                        size:
                            previous?.byteKey ||
                            (previous?.partialBytes !== undefined && previous.size !== undefined)
                                ? previous.size
                                : (metadata.size ?? previous?.size),
                        updatedAt: now,
                    };
                    yield* tx.put(records, record.id, record);
                    return record;
                })
            );
        }),
        bindRemoteId: (id, remoteId) => tables.transaction((tx) => bindRemoteId(tx, id, remoteId)),
        collectGarbage: Effect.fn("BlobStorage.collectGarbage")(function* ({
            olderThanMs,
            maxBytes,
            targetBytes = maxBytes === undefined ? undefined : Math.floor(maxBytes * 0.8),
            limit = 100,
            orphanGraceMs = 60 * 60_000,
        }: {
            olderThanMs: number;
            maxBytes?: number;
            targetBytes?: number;
            orphanGraceMs?: number;
            limit?: number;
        }) {
            if (
                (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes < 0)) ||
                (targetBytes !== undefined &&
                    (!Number.isFinite(targetBytes) ||
                        targetBytes < 0 ||
                        maxBytes === undefined ||
                        targetBytes > maxBytes)) ||
                !Number.isFinite(olderThanMs) ||
                olderThanMs < 0 ||
                !Number.isFinite(orphanGraceMs) ||
                orphanGraceMs < 0 ||
                !Number.isSafeInteger(limit) ||
                limit < 1
            )
                return yield* blobFailure("InvalidValue", "Invalid blob GC policy.");
            const now = yield* Clock.currentTimeMillis;
            const pressure =
                maxBytes !== undefined &&
                ((yield* tables.read(usage.total)) > maxBytes ||
                    Boolean((yield* tables.get(gcBudget, "head"))?.reclaiming));
            const cutoff = pressure ? now : now - olderThanMs;
            const collected = yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    const trims: Trim[] = [];
                    let count = 0;
                    const orphans = yield* tx.query(records, {
                        where: and(
                            lte(field("unreferencedAt"), now - orphanGraceMs),
                            ne(field("unreferencedAt"), undefined),
                            eq(field("writing"), undefined)
                        ),
                        orderBy: [{ field: field("unreferencedAt") }],
                        after: orphanCursor,
                        limit,
                    });
                    const lastOrphan = orphans.at(-1);
                    orphanCursor =
                        orphans.length === limit && lastOrphan
                            ? cursorOf(lastOrphan, { orderBy: [{ field: field("unreferencedAt") }] })
                            : undefined;
                    for (const { value: record } of orphans) {
                        if (yield* rooted(tx, record.id)) continue;
                        if (record.byteKey)
                            yield* tx.put(deletions, record.byteKey, { byteKey: record.byteKey });
                        yield* discardParts(tx, record);
                        yield* tx.delete(records, record.id);
                        count++;
                    }
                    if (options.attachmentBytesRetentionMode === "authoritative") return { count, trims };
                    const candidates = yield* tx.query(
                        {
                            select: [
                                q.sub("candidates", {
                                    from: { source: { objectType: "Blob" }, binding: "blob" },
                                    where: q.and(
                                        q.lte(q.field("blob", "lastAccessedAt"), q.literal(cutoff)),
                                        q.eq(q.field("blob", "writing"), q.literal(undefined)),
                                        q.or(
                                            q.ne(q.field("blob", "byteKey"), q.literal(undefined)),
                                            q.ne(q.field("blob", "partialBytes"), q.literal(undefined))
                                        ),
                                        q.ne(q.field("blob", "remoteId"), q.literal(undefined)),
                                        q.ne(q.field("blob", "state"), q.literal("staged")),
                                        q.ne(q.field("blob", "bytesRetained"), q.literal(true)),
                                        q.ne(q.field("blob", "rangesTrimmed"), q.literal(true))
                                    ),
                                    // Chromium Simple Cache's age × (size + entry overhead),
                                    // normalized to seconds/MiB. Larger, older copies go first.
                                    orderBy: [
                                        {
                                            expression: q.multiply(
                                                q.divide(
                                                    q.subtract(
                                                        q.literal(now),
                                                        q.field("blob", "lastAccessedAt")
                                                    ),
                                                    q.literal(1000)
                                                ),
                                                q.divide(
                                                    q.add(
                                                        q.coalesce(
                                                            q.field("blob", "partialBytes"),
                                                            q.field("blob", "size"),
                                                            q.literal(0)
                                                        ),
                                                        q.literal(512)
                                                    ),
                                                    q.literal(1024 * 1024)
                                                )
                                            ),
                                            direction: "desc",
                                        },
                                    ],
                                    page: { limit },
                                    select: [q.selectField("id", q.field("blob", "id"))],
                                }),
                            ],
                        },
                        { sources: { Blob: records } }
                    );
                    let remaining = pressure ? yield* usage.total(tx) : 0;
                    for (const { id } of candidates.candidates as readonly { id: string }[]) {
                        if (pressure && remaining <= targetBytes!) break;
                        const record = yield* tx.get(records, id);
                        if (
                            !record ||
                            (!record.byteKey && record.partialBytes === undefined) ||
                            record.state === "staged" ||
                            !record.remoteId
                        )
                            continue;
                        const refs = yield* byteRoots(tx, id);
                        if (refs.some(({ value }) => value.bytes)) continue;
                        if (refs.some(({ value }) => value.ranges)) {
                            const ranges = unionRanges(refs.flatMap(({ value }) => value.ranges ?? []));
                            const plan = trimPlan(record, ranges);
                            if (!plan.freed) {
                                yield* tx.put(records, id, { ...record, rangesTrimmed: true });
                            } else {
                                if (plan.copy.length) trims.push({ record, ranges, plan });
                                else {
                                    yield* publishTrim(tx, record, plan, []);
                                    count++;
                                }
                                remaining -= plan.freed;
                            }
                            continue;
                        }
                        if (record.byteKey)
                            yield* tx.put(deletions, record.byteKey, { byteKey: record.byteKey });
                        yield* discardParts(tx, record);
                        // Detach before IO. New readers see a miss and can cache a new immutable generation.
                        yield* tx.put(records, record.id, {
                            ...record,
                            byteKey: undefined,
                            parts: undefined,
                            partialBytes: undefined,
                        });
                        remaining -= record.partialBytes ?? record.size ?? 0;
                        count++;
                    }
                    yield* tx.put(gcBudget, "head", {
                        reclaiming: pressure && remaining > targetBytes!,
                    });
                    return { count, trims };
                })
            );
            let count = collected.count;
            for (const item of collected.trims) if (yield* Effect.scoped(trim(item))) count++;
            yield* drain();
            return count;
        }),
        recover,
    };
    return service;
});
