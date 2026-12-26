import { compiledModel, keyCode } from "@party-stack/ontology-storage/driver";
import { Schema } from "effect";
import type { ObjectColumns } from "./columns.js";
import type { CapturedChange, CapturedCommit, StorageModel } from "@party-stack/ontology-storage";

// pgoutput protocol v1, text tuples and transactional messages.
// https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html
const text = new TextDecoder("utf-8", { fatal: true });
class Message {
    private offset = 0;
    private readonly view: DataView;
    constructor(private readonly bytes: Uint8Array) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    byte() {
        return this.view.getUint8(this.offset++);
    }
    short() {
        const result = this.view.getUint16(this.offset);
        this.offset += 2;
        return result;
    }
    int() {
        const result = this.view.getUint32(this.offset);
        this.offset += 4;
        return result;
    }
    string(length: number) {
        if (length < 0 || length > this.bytes.length - this.offset)
            throw new Error("Invalid pgoutput text length.");
        const result = text.decode(this.bytes.subarray(this.offset, this.offset + length));
        this.offset += length;
        return result;
    }
    name() {
        const value = this.string(this.bytes.indexOf(0, this.offset) - this.offset);
        this.byte();
        return value;
    }
}
const key = Schema.Union([Schema.String, Schema.Finite]);
const entry = Schema.Struct({
    kind: Schema.Literals(["put", "delete"]),
    objectType: Schema.String,
    key,
});
const header = {
    source: Schema.String,
    generation: Schema.Int,
    previous: Schema.Int,
    revision: Schema.Int,
    operationId: Schema.optional(Schema.String),
    committedAt: Schema.Finite,
};
const binding = Schema.Struct({ objectType: Schema.String, logical: Schema.String, relation: Schema.String });
const decodeTag = Schema.decodeUnknownSync(
    Schema.fromJsonString(
        Schema.Struct({
            ...header,
            keys: Schema.Array(entry),
            bindings: Schema.optional(Schema.Array(binding)),
        })
    )
);
const batch = Schema.Struct({
    ...header,
    changes: Schema.Array(
        Schema.Struct({
            ...entry.fields,
            image: Schema.optional(
                Schema.Struct({
                    relation: Schema.String,
                    logical: Schema.String,
                    data: Schema.String,
                    columns: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
                })
            ),
        })
    ),
});
export type CapturedBatch = typeof batch.Type;
export const decodeBatch = Schema.decodeUnknownSync(Schema.fromJsonString(batch));

type Relation = { readonly schema: string; readonly name: string; readonly columns: string[] };
function relation(message: Message): Relation {
    const schema = message.name();
    const name = message.name();
    message.byte(); // replica identity
    const count = message.short();
    const columns: string[] = [];
    for (let i = 0; i < count; i++) {
        message.byte(); // flags
        columns.push(message.name());
        message.int(); // type OID
        message.int(); // type modifier
    }
    return { schema, name, columns };
}

// For a TOASTed column PostgreSQL may transmit 'unchanged'. Keep its
// earlier image in the same transaction. Never substitute a newer live row.
const unchanged = Symbol("unchanged");
function tuple(message: Message, columns: string[]) {
    if (columns.length !== message.short()) throw new Error("Mismatched pgoutput relation.");
    const values = new Map<string, string | null | typeof unchanged>();
    for (const name of columns) {
        switch (String.fromCharCode(message.byte())) {
            case "n":
                values.set(name, null);
                break;
            case "u":
                values.set(name, unchanged);
                break;
            case "t":
                values.set(name, message.string(message.int()));
                break;
            default:
                throw new Error("Expected pgoutput text tuple.");
        }
    }
    return values;
}
export type Binding = {
    readonly model: StorageModel;
    readonly schema: string;
    readonly table: string;
    readonly columns: ReadonlyMap<string, ObjectColumns>;
    readonly prefix: string;
    readonly source: string;
    readonly generation: number;
};

const address = (relation: string, table: string, key: string) => JSON.stringify([relation, table, key]);

export function imageBindings(request: Binding) {
    const physical = new Map([...request.columns].map(([name, layout]) => [layout.spec.table, name]));
    return new Map(
        [...compiledModel(request.model).stores].map(([object, store]) => [
            object.name,
            {
                objectType: object.name,
                logical: store.table.name,
                relation: physical.get(store.table.name) ?? request.table,
            },
        ])
    );
}

type Tag = ReturnType<typeof decodeTag>;
type Images = Map<string, ReturnType<typeof tuple> | null>;
function captureBatch(
    tag: Tag,
    rows: Images,
    generic: string,
    bindings: ReadonlyMap<string, typeof binding.Type>
): CapturedBatch {
    const { source, generation, previous, revision, committedAt, operationId } = tag;
    const changes = tag.keys.map((change) => {
        const target = bindings.get(change.objectType);
        if (!target) throw new Error("Unknown object type in captured commit.");
        const { logical, relation } = target;
        const row = rows.get(
            address(relation, relation === generic ? logical : relation, keyCode(change.key))
        );
        if (change.kind === "delete") {
            // Deleting an absent key need not write a tuple.
            if (row) throw new Error("Unexpected row after deletion.");
            return change;
        }
        const data = row?.get("data");
        if (!row || typeof data !== "string") throw new Error("Missing WAL image for a published key.");
        // Retain only the tagged final value. Never spool the other tenants,
        // projections, receipts or intermediate values in this transaction.
        const columns: Record<string, string | null> = {};
        for (const [name, value] of row) {
            if (!name.startsWith("c_")) continue;
            if (value === unchanged) throw new Error("Missing WAL image for a published column.");
            columns[name] = value;
        }
        return { ...change, image: { relation, logical, data, columns } };
    });
    return { source, generation, previous, revision, committedAt, operationId, changes };
}

export function readBatch(batch: CapturedBatch, request: Binding): CapturedCommit {
    if (batch.source !== request.source || batch.generation !== request.generation)
        throw new Error("Mismatched capture source.");
    const stores = compiledModel(request.model);
    const changes = batch.changes.map(({ kind, objectType, key, image }): CapturedChange => {
        const object = Object.hasOwn(request.model.objects, objectType)
            ? request.model.objects[objectType]
            : undefined;
        const store = object && stores.stores.get(object);
        if (!store) throw new Error("Unknown object type in captured commit.");
        if (kind === "delete") return { kind, objectType, key };
        if (!image || image.logical !== store.table.name)
            throw new Error("Mismatched row in captured commit.");
        const { relation, logical, data, columns } = image;
        const layout = request.columns.get(relation);
        if (layout ? layout.spec.table !== logical : relation !== request.table)
            throw new Error("Mismatched physical relation in captured commit.");
        const encoded = layout ? layout.unpack({ ...columns, data, row_key: keyCode(key) }) : data;
        return { kind, objectType, key, value: store.decode(store.table.decode(encoded)) };
    });
    const { previous, revision, committedAt, operationId } = batch;
    return { previous, revision, committedAt, operationId, changes };
}

interface Decoder {
    readonly schema: string;
    readonly prefix: string;
    readonly table: string;
    readonly typed: (relation: string) => boolean;
    readonly exclusiveSlot?: string;
    readonly bindings: (tag: Tag) => ReadonlyMap<string, typeof binding.Type> | undefined;
    readonly limit?: number;
}

/** Each peek begins with a fresh relation dictionary. A batch boundary must
 * be a commit. Its end LSN is safe to acknowledge only after durable storage. */
export function decodeBatches(messages: readonly { readonly data: Uint8Array }[], request: Decoder) {
    const relations = new Map<number, Relation>();
    const rows: Images = new Map();
    const tags = new Map<string, { tag: Tag; bindings: ReadonlyMap<string, typeof binding.Type> }>();
    const batches: CapturedBatch[] = [];
    let open = false;
    let end: string | undefined;
    for (const { data } of messages) {
        const message = new Message(data);
        const kind = String.fromCharCode(message.byte());
        switch (kind) {
            case "B":
                if (open) throw new Error("Nested pgoutput transaction.");
                open = true;
                tags.clear();
                rows.clear();
                break;
            case "R":
                relations.set(message.int(), relation(message));
                break;
            case "Y": // Type metadata. Text tuples are decoded with the installed layout.
                break;
            case "I":
            case "U":
            case "D": {
                const table = relations.get(message.int());
                if (!table) throw new Error("Missing pgoutput relation.");
                if (
                    table.schema !== request.schema ||
                    (table.name !== request.table && !request.typed(table.name))
                )
                    break;
                let role = String.fromCharCode(message.byte());
                let before: ReturnType<typeof tuple> | undefined;
                if (kind === "U" && (role === "K" || role === "O")) {
                    before = tuple(message, table.columns);
                    role = String.fromCharCode(message.byte());
                }
                if (kind === "D" ? role !== "K" && role !== "O" : role !== "N")
                    throw new Error("Missing pgoutput tuple.");
                const row = tuple(message, table.columns);
                const type = row.get("table_name");
                const key = row.get("row_key");
                if (typeof key !== "string") throw new Error("Missing published row key.");
                // A typed table may publish only row_key for a delete. It
                // has exactly one logical table, unlike the generic relation.
                const logical = table.name === request.table ? type : table.name;
                if (typeof logical !== "string") throw new Error("Missing published table identity.");
                const id = address(table.name, logical, key);
                const previous = rows.get(id) ?? before;
                for (const [name, value] of row)
                    if (value === unchanged && previous?.has(name)) row.set(name, previous.get(name)!);
                rows.set(id, kind === "D" ? null : row);
                break;
            }
            case "M": {
                if (message.byte() !== 1) break;
                message.int();
                message.int();
                const prefix = message.name();
                if (prefix !== request.prefix) {
                    if (request.exclusiveSlot) {
                        const owner = "party-stack:" + request.exclusiveSlot;
                        if (prefix === owner || prefix.startsWith(owner + ":"))
                            throw new Error("Another capture binding owns this slot.");
                    }
                    break;
                }
                const tag = decodeTag(message.string(message.int()));
                const bindings = request.bindings(tag);
                if (!bindings) break;
                if (!open || tags.has(tag.source)) throw new Error("Invalid or duplicate capture tag.");
                tags.set(tag.source, { tag, bindings });
                break;
            }
            case "C": {
                if (!open) throw new Error("Missing pgoutput transaction.");
                open = false;
                message.byte();
                message.int();
                message.int(); // Commit LSN
                end = message.int().toString(16) + "/" + message.int().toString(16);
                for (const { tag, bindings } of tags.values()) {
                    batches.push(captureBatch(tag, rows, request.table, bindings));
                    if (batches.length === request.limit) return { batches, end };
                }
                break;
            }
            case "T": {
                const count = message.int();
                message.byte();
                for (let i = 0; i < count; i++) {
                    const relation = relations.get(message.int());
                    if (
                        !relation ||
                        (relation.schema === request.schema &&
                            (request.table === relation.name || request.typed(relation.name)))
                    )
                        throw new Error("TRUNCATE is unsupported on a captured relation.");
                }
                break;
            }
            case "O": // Origin metadata.
                break;
            default:
                throw new Error("Unsupported pgoutput message.");
        }
    }
    if (open) throw new Error("Incomplete pgoutput transaction.");
    return { batches, end };
}

/** Direct adapter for a single namespace over retained WAL. */
export function decodeCommits(
    messages: readonly { readonly data: Uint8Array }[],
    request: Binding & {
        readonly after: number;
        readonly through: number;
        readonly limit: number;
    }
) {
    const bindings = imageBindings(request);
    const decoded = decodeBatches(messages, {
        ...request,
        typed: (name) => request.columns.has(name),
        bindings: (tag) =>
            tag.source === request.source &&
            tag.generation === request.generation &&
            tag.revision > request.after &&
            tag.revision <= request.through
                ? bindings
                : undefined,
    });
    return decoded.batches.map((batch) => readBatch(batch, request));
}
