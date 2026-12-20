import { compiledModel, keyCode } from "@party-stack/ontology-storage/driver";
import { Schema } from "effect";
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
const decodeTag = Schema.decodeUnknownSync(
    Schema.fromJsonString(
        Schema.Struct({
            source: Schema.String,
            generation: Schema.Int,
            previous: Schema.Int,
            revision: Schema.Int,
            operationId: Schema.optional(Schema.String),
            committedAt: Schema.Finite,
            keys: Schema.Array(
                Schema.Struct({
                    kind: Schema.Literals(["put", "delete"]),
                    objectType: Schema.String,
                    key: Schema.Union([Schema.String, Schema.Finite]),
                })
            ),
        })
    )
);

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
type Request = {
    readonly model: StorageModel;
    readonly schema: string;
    readonly table: string;
    readonly prefix: string;
    readonly source: string;
    readonly generation: number;
    readonly after: number;
    readonly through: number;
    readonly limit: number;
};
const address = (table: string, key: string) => JSON.stringify([table, key]);

/** Only emit transactions tagged by this binding. A multi-write transaction
 * can have many row images and only one final change per object. This decoder
 * deliberately ignores writes to bookkeeping and inactive module layouts. */
export function decodeCommits(messages: readonly { readonly data: Uint8Array }[], request: Request) {
    const stores = new Map(
        [...compiledModel(request.model).stores].map(([object, store]) => [object.name, store])
    );
    const objects = new Set([...stores.values()].map((store) => store.table.name));
    const relations = new Map<number, Relation>();
    const rows = new Map<string, string | null>();
    let tag: ReturnType<typeof decodeTag> | undefined;
    const commits: CapturedCommit[] = [];
    for (const { data } of messages) {
        const message = new Message(data);
        const kind = String.fromCharCode(message.byte());
        switch (kind) {
            case "B":
                tag = undefined;
                rows.clear();
                break;
            case "R":
                relations.set(message.int(), relation(message));
                break;
            case "I":
            case "U":
            case "D": {
                const table = relations.get(message.int());
                if (!table) throw new Error("Missing pgoutput relation.");
                if (table.name !== request.table || table.schema !== request.schema) break;
                let role = String.fromCharCode(message.byte());
                if (kind === "U" && (role === "K" || role === "O")) {
                    tuple(message, table.columns);
                    role = String.fromCharCode(message.byte());
                }
                if (kind === "D" ? role !== "K" && role !== "O" : role !== "N")
                    throw new Error("Missing pgoutput tuple.");
                const row = tuple(message, table.columns);
                const type = row.get("table_name");
                const key = row.get("row_key");
                if (typeof type !== "string" || typeof key !== "string")
                    throw new Error("Missing row identity in publication.");
                if (!objects.has(type)) break;
                const value = row.get("data");
                if (kind === "D") rows.set(address(type, key), null);
                else if (typeof value === "string") rows.set(address(type, key), value);
                else if (value !== unchanged) throw new Error("Missing published row data.");
                break;
            }
            case "M": {
                if (message.byte() !== 1) break;
                message.int();
                message.int(); // message LSN
                if (message.name() !== request.prefix) break;
                const item = decodeTag(message.string(message.int()));
                if (item.source !== request.source || item.generation !== request.generation) break;
                if (tag) throw new Error("Multiple capture tags for one authority in one transaction.");
                tag = item;
                break;
            }
            case "C": {
                if (!tag || tag.revision <= request.after || tag.revision > request.through) break;
                const changes = tag.keys.map(({ kind, objectType, key }): CapturedChange => {
                    const store = stores.get(objectType);
                    if (!store) throw new Error("Unknown object type in captured commit.");
                    const data = rows.get(address(store.table.name, keyCode(key)));
                    if (kind === "delete") {
                        // Deleting an absent key need not write a tuple.
                        if (typeof data === "string") throw new Error("Unexpected row after deletion.");
                        return { kind, objectType, key };
                    }
                    if (typeof data !== "string") throw new Error("Missing WAL image for a published key.");
                    return { kind, objectType, key, value: store.decode(store.table.decode(data)) };
                });
                const { previous, revision, committedAt, operationId } = tag;
                commits.push({ previous, revision, committedAt, operationId, changes });
                if (commits.length === request.limit || revision === request.through) return commits;
                break;
            }
        }
    }
    return commits;
}
