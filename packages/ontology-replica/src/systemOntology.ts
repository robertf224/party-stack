import { BackendError, BackendErrorKindSchema } from "@party-stack/ontology-backend";
import { o } from "@party-stack/ontology-spec";
import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table, eq, field } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { Temporal } from "temporal-polyfill";
import type { ReplicaStatus } from "./status.js";
import type { ActionMutatorRegistry } from "@party-stack/ontology-backend/actions";
import type { OntologyIR, QueryDocument, TypeDef } from "@party-stack/ontology-spec";

export interface PinWrite {
    readonly name: string;
    readonly query: QueryDocument;
    readonly inputs?: Readonly<Record<string, unknown>>;
    readonly attachments?: "none" | "all";
    /** Positive safe integer. Saving a version removes this name's downloads with lower versions,
     * unversioned ones included, and a lower version is not saved while a higher one is. */
    readonly version?: number;
}
export const PinErrorSchema = Schema.Struct({
    kind: BackendErrorKindSchema,
    message: Schema.String,
    retrying: Schema.optional(Schema.Boolean),
});
export type PinError = typeof PinErrorSchema.Type;
/** File counts the owning replica saves with a download, for observers in other processes. */
export const PinRecordProgressSchema = Schema.Struct({
    /** Distinct files the download's graph requires. */
    files: Schema.Number,
    /** Files stored locally, including cache hits. */
    downloaded: Schema.Number,
    /** The download's generation was installed. */
    installed: Schema.Boolean,
});
export type PinRecordProgress = typeof PinRecordProgressSchema.Type;
export interface PinRecord<Inputs extends Readonly<Record<string, unknown>> = Record<string, unknown>> {
    readonly id: string;
    readonly name: string;
    /** Exact query, attachment policy and version; names group revisions, not overwrite them. */
    readonly definition: string;
    readonly query: QueryDocument;
    readonly inputs: Inputs;
    readonly attachments: "none" | "all";
    readonly version?: number;
    readonly generation: string;
    readonly ready: boolean;
    /** A live owner schedules another attempt when error.retrying is true. */
    readonly error?: PinError;
    /** The last counts the owner saved for this generation, about once a second while it
     * downloads. Advisory: a retry restarts them and a refresh can change them. */
    readonly progress?: PinRecordProgress;
}
export interface PinUpdate {
    readonly set?: readonly PinWrite[];
    readonly remove?: readonly string[];
    /** Clear every revision and input of this named family. */
    readonly clearName?: string;
}
const inputs = Schema.Record(Schema.String, Schema.Unknown);
export const PinWriteSchema = Schema.Struct({
    name: Schema.NonEmptyString,
    query: QueryDocumentSchema,
    inputs: Schema.optional(inputs),
    attachments: Schema.optional(Schema.Literals(["none", "all"])),
    version: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))
    ),
});
export const PinRecordSchema = Schema.Struct({
    ...PinWriteSchema.fields,
    id: Schema.String,
    definition: Schema.String,
    inputs,
    attachments: Schema.Literals(["none", "all"]),
    generation: Schema.String,
    ready: Schema.Boolean,
    error: Schema.optional(PinErrorSchema),
    progress: Schema.optional(PinRecordProgressSchema),
});
export const PinUpdateSchema = Schema.Struct({
    set: Schema.optional(Schema.Array(PinWriteSchema)),
    remove: Schema.optional(Schema.Array(Schema.String)),
    clearName: Schema.optional(Schema.NonEmptyString),
});

// The portable canonical encoding preserves scalar types and sorts object keys.
// Hash only that canonical representation, never insertion-order JSON.
const identity = Table.make<unknown>({ name: "pin-identity" });
const fingerprint = (value: unknown) => digestBytesSync(new TextEncoder().encode(identity.encode(value)));
// An unversioned definition keeps the key it had before versions existed, so its downloads
// keep their IDs and byte owners.
export const pinDefinitionKey = (pin: Pick<PinWrite, "query" | "attachments" | "version">): string =>
    fingerprint({
        query: pin.query,
        attachments: pin.attachments ?? "none",
        ...(pin.version === undefined ? {} : { version: pin.version }),
    });
export const pinRecordKey = (pin: PinWrite): string =>
    fingerprint([pin.name, pinDefinitionKey(pin), pin.inputs ?? {}]);

/** A download without a version orders before every versioned one of its name. */
const versionOf = (pin: { readonly version?: number }) => pin.version ?? 0;
/** The downloads a higher version of their name supersedes. Names without versions keep
 * every revision. */
export const supersededPins = (
    pins: readonly { readonly id: string; readonly name: string; readonly version?: number }[],
    floors: ReadonlyMap<string, number> = new Map()
): string[] => {
    const newest = new Map(floors);
    for (const pin of pins) newest.set(pin.name, Math.max(newest.get(pin.name) ?? 0, versionOf(pin)));
    return pins.filter((pin) => versionOf(pin) < newest.get(pin.name)!).map((pin) => pin.id);
};

const property = (name: string, type: TypeDef) => ({ name, displayName: name, type });
export const pinOntology: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Pin",
            displayName: "Download",
            pluralDisplayName: "Downloads",
            primaryKey: "id",
            icon: { name: "download" },
            color: "#76b6a3",
            properties: [
                ...["id", "name", "definition", "attachments", "generation"].map((name) =>
                    property(name, o.string({}))
                ),
                property("query", o.unknown({})),
                property("inputs", o.unknown({})),
                // The write schema enforces a safe integer. The ontology's integer type is only
                // 32 bits, while a double stores the entire safe integer range exactly.
                property("version", o.optional({ type: o.double({}) })),
                property("ready", o.boolean({})),
                property("error", o.optional({ type: o.unknown({}) })),
                property("progress", o.optional({ type: o.unknown({}) })),
            ],
        },
    ],
    actionTypes: [
        {
            name: "updatePins",
            displayName: "Update downloads",
            logic: [],
            parameters: [property("change", o.unknown({}))],
        },
    ],
};

/** The same pure mutator runs in the owned control backend and the tab's normal
 * optimistic replica. Acquisition and byte IO never run inside this transaction. */
export const pinMutators = {
    updatePins: Effect.fnUntraced(function* (tx, invocation) {
        const change = yield* Schema.decodeUnknownEffect(PinUpdateSchema)(invocation.parameters.change).pipe(
            Effect.mapError(
                (cause) =>
                    new BackendError({
                        operation: "pins.update",
                        kind: "InvalidRequest",
                        retryable: false,
                        message: "Invalid download request.",
                        cause,
                    })
            )
        );
        const removed = new Set(change.remove);
        if (change.clearName !== undefined)
            for (const row of yield* tx.loadSubset("Pin", {
                where: eq(field("name"), change.clearName),
            }))
                removed.add(String(row.key));
        // Removing what a write supersedes in the same transaction stops its acquisition before
        // the owner reconciles again. A write older than a saved version of its name is dropped,
        // so a client still running an earlier release cannot restore an incompatible download.
        const writes = change.set ?? [];
        const saved: { id: string; name: string; version?: number }[] = [];
        for (const name of new Set(writes.map((write) => write.name)))
            for (const row of yield* tx.loadSubset("Pin", { where: eq(field("name"), name) }))
                if (!removed.has(String(row.key)))
                    saved.push({
                        id: String(row.key),
                        name,
                        version: row.value.version as number | undefined,
                    });
        const floors = new Map<string, number>();
        for (const write of writes)
            floors.set(write.name, Math.max(floors.get(write.name) ?? 0, versionOf(write)));
        for (const id of supersededPins(saved, floors)) removed.add(id);
        const newest = new Map(floors);
        for (const pin of saved) newest.set(pin.name, Math.max(newest.get(pin.name)!, versionOf(pin)));
        for (const id of removed) yield* tx.delete("Pin", id);
        for (const write of writes) {
            if (versionOf(write) < newest.get(write.name)!) continue;
            const id = pinRecordKey(write);
            const previous = yield* tx.get("Pin", id);
            if (previous && !previous.error) continue;
            yield* tx.put("Pin", {
                ...write,
                id,
                definition: pinDefinitionKey(write),
                inputs: write.inputs ?? {},
                attachments: write.attachments ?? "none",
                generation: invocation.id,
                ready: false,
            });
        }
    }),
} satisfies ActionMutatorRegistry;

/** The key of the one `Replica` row: the replica serving this endpoint. */
export const REPLICA_STATUS_ID = "replica";
/**
 * The replica serving an endpoint, as its clients see it: whether it reaches its own source, its
 * sign-in, its last sync and its definition. Only state that changes when the replica
 * does, not per load, so clients can sync it like any row; detailed diagnostics stay with devtools.
 */
export const replicaStatusObjectType: OntologyIR["objectTypes"][number] = {
    name: "Replica",
    displayName: "Replica",
    pluralDisplayName: "Replicas",
    primaryKey: "id",
    icon: { name: "database" },
    properties: [
        property("id", o.string({})),
        property("sourceId", o.string({})),
        property("upstreamId", o.string({})),
        {
            ...property("reachable", o.boolean({})),
            description: "Whether the replica can reach its source over the network links it uses.",
        },
        property(
            "authentication",
            o.optional({
                type: o.string({
                    constraint: o.StringConstraint.enum({
                        options: ["pending", "active", "inactive", "needs-auth", "error"].map((value) => ({
                            value,
                            label: value,
                        })),
                    }),
                }),
            })
        ),
        {
            ...property("authenticationError", o.optional({ type: o.string({}) })),
            description: "Why the connection needs a sign-in or failed, when known.",
        },
        property("lastSyncedAt", o.optional({ type: o.timestamp({}) })),
        property("lastSyncError", o.optional({ type: o.string({}) })),
        property("definitionHash", o.optional({ type: o.string({}) })),
        property("definitionError", o.optional({ type: o.string({}) })),
        property("replicationError", o.optional({ type: o.string({}) })),
    ],
};

/**
 * An endpoint's system ontology: its offline downloads (`Pin`, changed with `updatePins`) and the
 * replica serving it (`Replica`, one row). Served as the `system` resource and synced by clients
 * like any other ontology; access is the endpoint's internal access for now.
 */
const optional = (name: string, type: TypeDef) => property(name, o.optional({ type }));
const bytes = o.double({});
const capacityEstimate = o.struct({
    fields: [
        property("scope", o.string({})),
        optional("usedBytes", bytes),
        optional("limitBytes", bytes),
        optional("availableBytes", bytes),
    ],
});
const cacheBudget = [optional("maxBytes", bytes), optional("targetBytes", bytes)];
/** The name of the system ontology's usage function. */
export const REPLICA_USAGE_QUERY = "replicaUsage";
/**
 * `replicaUsage()`: what the replica stores and has room for (`ReplicaUsage`), measured when it
 * is called. A function rather than properties of the `Replica` row, because measuring
 * reads sizes from storage and nothing needs it kept current.
 */
const replicaUsageQuery: OntologyIR["functions"][number] = {
    name: REPLICA_USAGE_QUERY,
    displayName: "Replica usage",
    description: "What the replica stores and has room for, measured now.",
    parameters: [],
    returnType: o.struct({
        fields: [
            optional(
                "capacity",
                o.struct({
                    fields: [
                        optional("memory", capacityEstimate),
                        optional("storage", capacityEstimate),
                        optional("memoryError", o.string({})),
                        optional("storageError", o.string({})),
                    ],
                })
            ),
            property(
                "cache",
                o.struct({
                    fields: [
                        optional(
                            "attachments",
                            o.struct({ fields: [property("bytes", bytes), ...cacheBudget] })
                        ),
                        property(
                            "objects",
                            o.struct({
                                fields: [
                                    property("bytes", bytes),
                                    optional(
                                        "byObjectType",
                                        o.list({
                                            elementType: o.struct({
                                                fields: [
                                                    property("objectType", o.string({})),
                                                    property("bytes", bytes),
                                                ],
                                            }),
                                        })
                                    ),
                                    ...cacheBudget,
                                ],
                            })
                        ),
                    ],
                })
            ),
        ],
    }),
};
export const systemOntology: OntologyIR = {
    ...pinOntology,
    objectTypes: [...pinOntology.objectTypes, replicaStatusObjectType],
    functions: [replicaUsageQuery],
};

export interface ReplicaStatusRecord {
    readonly id: string;
    readonly sourceId: string;
    readonly upstreamId: string;
    readonly reachable: boolean;
    readonly authentication?: "pending" | "active" | "inactive" | "needs-auth" | "error";
    readonly authenticationError?: string;
    readonly lastSyncedAt?: Temporal.Instant;
    readonly lastSyncError?: string;
    readonly definitionHash?: string;
    readonly definitionError?: string;
    readonly replicationError?: string;
}

/** The `Replica` row for a replica's status. */
export function replicaStatusRecord(status: ReplicaStatus): ReplicaStatusRecord {
    const authentication = status.authentication;
    const lastSuccess =
        status.lastSync?.outcome === "success"
            ? Temporal.Instant.fromEpochMilliseconds(status.lastSync.finishedAt)
            : undefined;
    const record: ReplicaStatusRecord = {
        id: REPLICA_STATUS_ID,
        sourceId: status.sourceId,
        upstreamId: status.upstreamId,
        reachable: status.networkOnline,
        authentication: authentication?.status,
        authenticationError: authentication && "error" in authentication ? authentication.error : undefined,
        lastSyncedAt: lastSuccess,
        lastSyncError: status.lastSync?.outcome === "failure" ? status.lastSync.error?.message : undefined,
        definitionHash: status.definition?.hash,
        definitionError: status.definition?.error?.message,
        replicationError: status.replicationError?.message,
    };
    // Stored rows leave unset properties out; so does the record, so an unchanged status compares equal.
    return Object.fromEntries(
        Object.entries(record).filter(([, value]) => value !== undefined)
    ) as unknown as ReplicaStatusRecord;
}
