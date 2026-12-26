import { BackendError, BackendErrorKindSchema } from "@party-stack/ontology-backend";
import { ActionRequestSchema } from "@party-stack/ontology-backend/protocol";
import { Type, StringConstraint } from "@party-stack/ontology-spec";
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
}
export interface PinRecord<Inputs extends Readonly<Record<string, unknown>> = Record<string, unknown>> {
    readonly id: string;
    readonly name: string;
    /** Exact query and attachment policy; names group revisions, not overwrite them. */
    readonly definition: string;
    readonly query: QueryDocument;
    readonly inputs: Inputs;
    readonly attachments: "none" | "all";
    readonly generation: string;
    readonly ready: boolean;
    readonly error?: { readonly kind: BackendError["kind"]; readonly message: string };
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
});
export const PinRecordSchema = Schema.Struct({
    ...PinWriteSchema.fields,
    id: Schema.String,
    definition: Schema.String,
    inputs,
    attachments: Schema.Literals(["none", "all"]),
    generation: Schema.String,
    ready: Schema.Boolean,
    error: Schema.optional(Schema.Struct({ kind: BackendErrorKindSchema, message: Schema.String })),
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
export const pinDefinitionKey = (pin: Pick<PinWrite, "query" | "attachments">): string =>
    fingerprint({ query: pin.query, attachments: pin.attachments ?? "none" });
export const pinRecordKey = (pin: PinWrite): string =>
    fingerprint([pin.name, pinDefinitionKey(pin), pin.inputs ?? {}]);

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
                    property(name, Type.string({}))
                ),
                property("query", Type.unknown({})),
                property("inputs", Type.unknown({})),
                property("ready", Type.boolean({})),
                property("error", Type.optional({ type: Type.unknown({}) })),
            ],
        },
    ],
    actionTypes: [
        {
            name: "updatePins",
            displayName: "Update downloads",
            logic: [],
            parameters: [property("change", Type.unknown({}))],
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
        for (const id of removed) yield* tx.delete("Pin", id);
        for (const write of change.set ?? []) {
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
        property("id", Type.string({})),
        property("sourceId", Type.string({})),
        property("upstreamId", Type.string({})),
        {
            ...property("reachable", Type.boolean({})),
            description: "Whether the replica can reach its source over the network links it uses.",
        },
        property(
            "authentication",
            Type.optional({
                type: Type.string({
                    constraint: StringConstraint.enum({
                        options: ["pending", "active", "inactive", "needs-auth", "error"].map((value) => ({
                            value,
                            label: value,
                        })),
                    }),
                }),
            })
        ),
        {
            ...property("authenticationError", Type.optional({ type: Type.string({}) })),
            description: "Why the connection needs a sign-in or failed, when known.",
        },
        property("lastSyncedAt", Type.optional({ type: Type.timestamp({}) })),
        property("lastSyncError", Type.optional({ type: Type.string({}) })),
        property("definitionHash", Type.optional({ type: Type.string({}) })),
        property("definitionError", Type.optional({ type: Type.string({}) })),
        property("replicationError", Type.optional({ type: Type.string({}) })),
    ],
};

/**
 * An endpoint's system ontology: its offline downloads (`Pin`, changed with `updatePins`) and the
 * replica serving it (`Replica`, one row). Served as the `system` resource and synced by clients
 * like any other ontology; access is the endpoint's internal access for now.
 */
const optional = (name: string, type: TypeDef) => property(name, Type.optional({ type }));
const bytes = Type.double({});
const capacityEstimate = Type.struct({
    fields: [
        property("scope", Type.string({})),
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
    returnType: Type.struct({
        fields: [
            optional(
                "capacity",
                Type.struct({
                    fields: [
                        optional("memory", capacityEstimate),
                        optional("storage", capacityEstimate),
                        optional("memoryError", Type.string({})),
                        optional("storageError", Type.string({})),
                    ],
                })
            ),
            property(
                "cache",
                Type.struct({
                    fields: [
                        optional(
                            "attachments",
                            Type.struct({ fields: [property("bytes", bytes), ...cacheBudget] })
                        ),
                        property(
                            "objects",
                            Type.struct({
                                fields: [
                                    property("bytes", bytes),
                                    optional(
                                        "byObjectType",
                                        Type.list({
                                            elementType: Type.struct({
                                                fields: [
                                                    property("objectType", Type.string({})),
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
/** Only inspectable queue state crosses this boundary. Request parameters,
 * attachment handles, provider errors, retry tokens and receipts stay private. */
const pendingActionType: OntologyIR["objectTypes"][number] = {
    name: "PendingAction",
    displayName: "Pending action",
    pluralDisplayName: "Pending actions",
    primaryKey: "id",
    properties: [
        property("id", Type.string({})),
        property("actionType", Type.string({})),
        property("state", Type.string({})),
        property("attempts", Type.integer({})),
        property("optimistic", Type.boolean({})),
        property("forwarding", Type.boolean({})),
    ],
};
export const pendingActionRecord = (
    entry: import("@party-stack/ontology-backend/protocol").PendingAction & { readonly forwarding: boolean }
) => ({
    id: entry.invocation.id,
    actionType: entry.invocation.name,
    state: entry.state,
    attempts: entry.attempts,
    optimistic: entry.optimistic,
    forwarding: entry.forwarding,
});
export type PendingActionRecord = ReturnType<typeof pendingActionRecord>;
const commands = [
    { name: "retryPendingAction", command: "retry", displayName: "Retry pending action" },
    { name: "removePendingAction", command: "remove", displayName: "Remove pending action" },
    { name: "editPendingAction", command: "edit", displayName: "Edit pending action" },
] as const;

/** Decode the same control request for authorization and dispatch. */
export const pendingActionCommand = Effect.fnUntraced(function* (
    request: import("@party-stack/ontology-backend").ActionRequest
) {
    const command = commands.find((entry) => entry.name === request.name)?.command;
    if (!command) return undefined;
    const invalid = () =>
        new BackendError({
            kind: "InvalidRequest",
            operation: "ControlOutbox",
            message: "Invalid pending action command.",
            retryable: false,
            actionOutcome: "not-committed",
        });
    const id = request.parameters.id;
    if (typeof id !== "string" || !id || !request.id || request.attachmentUploads?.length)
        return yield* invalid();
    const invocation =
        command === "edit"
            ? yield* Schema.decodeUnknownEffect(ActionRequestSchema)(request.parameters.invocation).pipe(
                  Effect.mapError(invalid)
              )
            : undefined;
    if (invocation && invocation.id !== id) return yield* invalid();
    return { command, id, invocation };
});

export const systemOntology: OntologyIR = {
    ...pinOntology,
    objectTypes: [...pinOntology.objectTypes, replicaStatusObjectType, pendingActionType],
    functions: [replicaUsageQuery],
    actionTypes: [
        ...pinOntology.actionTypes,
        ...commands.map(({ name, displayName, command }) => ({
            name,
            displayName,
            logic: [],
            parameters: [
                property("id", Type.string({})),
                ...(command === "edit" ? [property("invocation", Type.unknown({}))] : []),
            ],
        })),
    ],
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

/** Local outbox readers already own the invocation details. Keep this
 * capability out of the replicated system schema, where PendingAction
 * intentionally exposes summaries only. No copy of the details is stored. */
export const outboxOntology: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            ...pendingActionType,
            properties: [...pendingActionType.properties, property("entry", Type.unknown({}))],
        },
    ],
};

/** Action records contain private parameters and receipts. They are available
 * by ID only inside a trusted replica session, never on the public system backend. */
export const sessionOntology: OntologyIR = {
    ...systemOntology,
    objectTypes: [
        ...systemOntology.objectTypes,
        {
            name: "Action",
            displayName: "Action",
            pluralDisplayName: "Actions",
            primaryKey: "id",
            properties: [property("id", Type.string({}))],
        },
    ],
};
