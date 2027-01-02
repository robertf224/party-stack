import { resolveType } from "@party-stack/ontology-spec/utils";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import { objectAttachmentPositions, attachmentConstraintFailure } from "../blobs/attachments.js";
import {
    attachmentError,
    codecError,
    configurationError,
    OntologyStorageError,
    UniqueConstraint,
} from "../errors.js";
import { field, lt, type Key, type Row, type Table, type Query } from "../model.js";
import type { BlobStorageService } from "../blobs/index.js";
import type { Transaction } from "../tables.js";
import type { CompiledObject, ObjectStore } from "./model.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

type Value = Record<string, unknown>;

/** A physical object table, including its layout generation, in the active
 * transaction. A native writer must update the same indexes and version tokens
 * as a Tables writer. The authority owns attachment roots and journal entries. */
export interface WriteTarget {
    readonly objectType: string;
    readonly table: Table<Value>;
    readonly tx: Transaction;
}
export interface Expiration {
    readonly by: string;
    /** Exclusive. A row at this exact instant is retained. */
    readonly before: Temporal.Instant;
    readonly limit: number;
}

/** Decline synchronously to use the shared writer. Once accepted, a failure
 * rolls back the entire enclosing transaction, including any earlier writes. */
export interface StoreWrites {
    /** A nonempty batch of validated, distinct, new rows in storage representation. */
    readonly append?: (
        target: WriteTarget,
        rows: readonly Row<Value>[]
    ) => Effect.Effect<void, OntologyStorageError> | undefined;
    /** Remove at most one bounded page. Return every key actually deleted. */
    readonly expire?: (
        target: WriteTarget,
        request: Expiration & { readonly query: Query }
    ) => Effect.Effect<readonly Key[], OntologyStorageError> | undefined;
}

interface Binding {
    readonly namespace: string;
    readonly ir: OntologyIR;
    readonly object: ObjectStore<unknown>;
    readonly store: CompiledObject;
    readonly tx: Transaction;
    readonly blobs?: BlobStorageService;
    readonly writes?: StoreWrites;
}
function physical({ object, store, tx }: Binding): WriteTarget {
    return { objectType: object.name, table: store.table, tx };
}
const owner = ({ namespace, store }: Binding, key: Key) =>
    JSON.stringify(["object", namespace, store.owner, key]);
const duplicate = (table: string) =>
    new OntologyStorageError({
        operation: "append",
        reason: new UniqueConstraint({
            table,
            index: "primary",
            message: "Append requires new, distinct primary keys.",
        }),
    });

/** A handle may occur under different constraints in the same row.
 * Validate each position before collapsing duplicates for retention. */
export const checkedAttachments = Effect.fnUntraced(function* (
    blobs: BlobStorageService,
    tx: Transaction,
    ir: OntologyIR,
    objectType: string,
    value: Value
) {
    const ids = new Set<string>();
    for (const { attachment, target } of objectAttachmentPositions(ir, objectType, value)) {
        ids.add(attachment.id);
        if (!blobs.authoritative || !target.checks?.length) continue;
        const info = yield* blobs
            .metadataIn(tx, attachment.id)
            .pipe(Effect.mapError((cause) => attachmentError("attachment.metadata", cause)));
        if (!info?.byteKey || info.size === undefined || info.type === undefined)
            return yield* codecError("encode", new TypeError("Attachment metadata is unavailable."));
        const reason = attachmentConstraintFailure(info, target);
        if (reason) return yield* codecError("encode", new TypeError(reason));
    }
    return [...ids];
});
export const appendObjects = Effect.fnUntraced(function* (binding: Binding, values: readonly unknown[]) {
    if (!values.length) return [];
    const { tx, object, store, ir, writes, blobs } = binding;
    const rows = yield* Effect.try({
        try: () =>
            values.map((value) => {
                const encoded = store.encode(value);
                return { key: store.key(encoded[object.definition.primaryKey]), value: encoded };
            }),
        catch: (cause) => codecError("encode", cause),
    });
    const keys = rows.map((row) => row.key);
    if (new Set(keys).size !== keys.length || (yield* tx.getMany(store.table, keys)).length)
        return yield* duplicate(store.table.name);
    if (blobs && store.hasAttachments) {
        const roots = yield* Effect.forEach(rows, ({ key, value }) =>
            Effect.map(checkedAttachments(blobs, tx, ir, object.name, value), (ids) => ({
                owner: owner(binding, key),
                bytes: false,
                ids,
            }))
        );
        yield* blobs
            .in(tx)
            .retainMany(roots)
            .pipe(Effect.mapError((cause) => attachmentError("append.retain", cause)));
    }
    const accepted = writes?.append?.(physical(binding), rows);
    if (!accepted) {
        yield* tx.putMany(store.table, rows);
        return rows;
    }
    yield* accepted;
    // Read back one batch to ensure every key is present and publish the
    // canonical row, even if the native store normalized its representation.
    const found = new Map((yield* tx.getMany(store.table, keys)).map((row) => [row.key, row]));
    if (found.size !== keys.length)
        return yield* configurationError("append", "Native append did not write every object.");
    for (const row of rows) {
        const stored = found.get(row.key);
        if (!stored || store.table.encode(stored.value) !== store.table.encode(row.value))
            return yield* configurationError("append", "Native append must preserve each submitted value.");
    }
    return rows;
});

export function checkRetention(ir: OntologyIR, objectType: string, by: string) {
    const object = ir.objectTypes.find((type) => type.name === objectType);
    const property = object?.properties.find((p) => p.name === by);
    if (!property || resolveType(ir, property.type).kind !== "timestamp")
        throw new TypeError("Retention requires a non-optional timestamp property.");
}

export const expireObjects = Effect.fnUntraced(function* (binding: Binding, request: Expiration) {
    const { tx, object, store, ir, writes, blobs } = binding;
    yield* Effect.try({
        try: () => checkRetention(ir, object.name, request.by),
        catch: () => configurationError("expire", "Retention requires a non-optional timestamp property."),
    });
    if (
        !Number.isSafeInteger(request.limit) ||
        request.limit <= 0 ||
        !(request.before instanceof Temporal.Instant)
    )
        return yield* configurationError(
            "expire",
            "Expiration requires an instant and a positive batch limit."
        );
    const by = field(request.by);
    const query = { where: lt(by, request.before), orderBy: [{ field: by }], limit: request.limit };
    const accepted = writes?.expire?.(physical(binding), { ...request, query });
    const keys = accepted ? yield* accepted : (yield* tx.query(store.table, query)).map((row) => row.key);
    if (!keys.length) return keys;
    if (accepted) {
        if (
            keys.length > request.limit ||
            new Set(keys).size !== keys.length ||
            (yield* tx.getMany(store.table, keys)).length
        )
            return yield* configurationError(
                "expire",
                "Native expiration must return distinct deleted keys within the requested limit."
            );
    } else if (tx.deleteMany) yield* tx.deleteMany(store.table, keys);
    else for (const key of keys) yield* tx.delete(store.table, key);
    if (blobs && store.hasAttachments)
        yield* blobs
            .in(tx)
            .retainMany(keys.map((key) => ({ owner: owner(binding, key), ids: [] })))
            .pipe(Effect.mapError((cause) => attachmentError("expire.release", cause)));
    return keys;
});
