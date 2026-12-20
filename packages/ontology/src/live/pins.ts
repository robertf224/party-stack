import { BackendError } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import {
    makeReplica,
    pinMutators,
    systemOntology,
    pinRecordKey,
    pinDefinitionKey,
    type PinRecord,
    type PinWrite,
    type ReplicaStatusRecord,
    type ReplicaUsage,
    REPLICA_USAGE_QUERY,
    ReplicaUsageSchema,
} from "@party-stack/ontology-replica";
import { materializeQuery } from "@party-stack/ontology-replica";
import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { BasicIndex, createLiveQueryCollection, eq, and, type Collection } from "@tanstack/db";
import { Effect, Fiber, Scope, Stream, Schema } from "effect";
import { persistedCollectionOptions, scopedCollection } from "../tanstack/collections.js";
import { ontologySubset } from "../tanstack/subset.js";
import { makeLiveQuery } from "./liveQuery.js";
import type { LiveOntology } from "./LiveOntology.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryInputs } from "@party-stack/ontology-spec/query";
import type { DbClient } from "@tanstack/db";

export type PinInputs = Readonly<Record<string, unknown>>;
export type NoPinInputs = Record<string, never>;
declare const pinInputType: unique symbol;
export interface PinDescriptor<Inputs extends PinInputs = NoPinInputs> {
    readonly name: string;
    readonly query: QueryDocument;
    readonly attachments: "none" | "all";
    readonly [pinInputType]?: Inputs;
}
/** The inputs a typed pin query requires, or none. */
type TypedPinInputs<Q> = [QueryInputs<Q>] extends [never] ? NoPinInputs : Extract<QueryInputs<Q>, PinInputs>;
/**
 * Pure metadata; binding it does not request or replace a download. The query is a typed query,
 * or a record of them, whose inputs become the pin's; or a query document, with its inputs given
 * as the type argument.
 */
export function definePin<const Q extends AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>>(
    name: string,
    options: { readonly query: Q; readonly attachments?: "none" | "all" }
): PinDescriptor<TypedPinInputs<Q>>;
export function definePin<Inputs extends PinInputs = NoPinInputs>(
    name: string,
    options: { readonly query: QueryDocument; readonly attachments?: "none" | "all" }
): PinDescriptor<Inputs>;
export function definePin(
    name: string,
    options: { readonly query: unknown; readonly attachments?: "none" | "all" }
): PinDescriptor<PinInputs> {
    const query = isTypedQuery(options.query)
        ? compileQuery(options.query, { entityMode: true }).document
        : options.query;
    return {
        name: Schema.decodeUnknownSync(Schema.NonEmptyString)(name),
        query: Schema.decodeUnknownSync(QueryDocumentSchema)(query),
        attachments: options.attachments ?? "none",
    };
}
export type PinInputArgs<Inputs extends PinInputs> = {} extends Inputs ? [inputs?: Inputs] : [inputs: Inputs];
export interface BoundPins<Inputs extends PinInputs> {
    readonly collection: Collection<PinRecord<Inputs>>;
    readonly id: (...args: PinInputArgs<Inputs>) => string;
    readonly set: (...args: PinInputArgs<Inputs>) => Promise<void>;
    readonly remove: (...args: PinInputArgs<Inputs>) => Promise<void>;
    readonly update: (change: {
        readonly set?: readonly Inputs[];
        readonly remove?: readonly Inputs[];
    }) => Promise<void>;
    /** Remove this named family across all query revisions. */
    readonly clear: () => Promise<void>;
}
export interface OntologyPins {
    <Inputs extends PinInputs>(definition: PinDescriptor<Inputs>): BoundPins<Inputs>;
    readonly collection: Collection<PinRecord, string>;
    readonly remove: (id: string) => Promise<void>;
    readonly clear: (name: string) => Promise<void>;
}

/**
 * A view's system ontology, as collections: its downloads (`Pin`, changed with `updatePins`; `pins`
 * is the convenience API over them) and one `Replica` row (key `"replica"`), the status of the
 * replica the view's data syncs through. That is the server's replica for a view over another
 * server, otherwise the view's own.
 */
export interface OntologySystem {
    /** Query this view's control replica, including redacted PendingAction rows. */
    readonly liveQuery: LiveOntology["liveQuery"];
    readonly objects: {
        readonly Pin: Collection<PinRecord, string>;
        readonly Replica: Collection<ReplicaStatusRecord, string>;
    };
    readonly actions: {
        readonly updatePins: (parameters: {
            readonly change: {
                readonly set?: readonly PinWrite[];
                readonly remove?: readonly string[];
                readonly clearName?: string;
            };
        }) => Promise<void>;
    };
    readonly functions: {
        /** What that replica stores and has room for: cache bytes by object type, the attachment
         * cache, budgets and platform capacity. Measured each time it is called, so call it when
         * a screen that shows it opens, not on every render. */
        readonly replicaUsage: () => Promise<ReplicaUsage>;
    };
}

export const makeOntologyPins = Effect.fnUntraced(function* (options: {
    readonly backend: Effect.Effect<OntologyBackendService, BackendError, Scope.Scope>;
    readonly dbClient: DbClient;
}) {
    const runtime = yield* Runtime;
    const owner = yield* Effect.scope;
    const captured = yield* Effect.context<Runtime>();
    // This is a scoped replica resource, not a result cache. Merely opening an
    // application view does not open the administrative transport or acquire pins.
    const control = yield* Effect.cached(
        Scope.provide(
            Effect.gen(function* () {
                const backend = yield* options.backend;
                return yield* makeReplica({
                    id: JSON.stringify([runtime.namespace, "system-view"]),
                    definition: { kind: "static", ir: systemOntology },
                    backend,
                    context: {},
                    mutators: pinMutators,
                });
            }).pipe(Effect.provideService(Runtime, runtime)),
            owner
        )
    );
    const systemCollection = <Row extends object>(objectType: "Pin" | "Replica", name: string) =>
        Effect.flatMap(
            persistedCollectionOptions<Row, string>({
                id: JSON.stringify([runtime.namespace, name]),
                getKey: (row) => (row as { readonly id: string }).id,
                primaryKey: "id",
                changes: Stream.empty,
                load: (subset) =>
                    Effect.flatMap(control, (replica) =>
                        replica.readSubset(ontologySubset(subset, systemOntology, objectType))
                    ).pipe(
                        Effect.map((rows) =>
                            rows.map((row) => ({ key: row.key, value: row.value as unknown as Row }))
                        )
                    ),
                // These small system collections need a result, not an ordered
                // revision fence. The live query owns acquisition and release.
                observe: (subset) =>
                    Stream.unwrap(
                        Effect.map(control, (replica) =>
                            materializeQuery(
                                replica.liveQuery(
                                    objectDocument(ontologySubset(subset, systemOntology, objectType))
                                )
                            )
                        )
                    ).pipe(
                        Stream.map(({ rows }) => ({
                            reset: true,
                            rows: (rows as { value: Row & { id: string } }[]).map(({ value }) => ({
                                key: value.id,
                                value,
                            })),
                            removed: [],
                        }))
                    ),
            }),
            (collectionOptions) => scopedCollection(collectionOptions, options.dbClient)
        );
    const collection = yield* systemCollection<PinRecord>("Pin", "pins");
    const replicaCollection = yield* systemCollection<ReplicaStatusRecord>("Replica", "replica-status");
    const update = (change: { set?: readonly PinWrite[]; remove?: readonly string[]; clearName?: string }) =>
        Effect.runPromiseWith(captured)(
            Effect.suspend(() =>
                owner.state._tag === "Closed"
                    ? Effect.fail(
                          new BackendError({
                              operation: "pins",
                              kind: "Unavailable",
                              retryable: false,
                              message: "Ontology view is closed.",
                          })
                      )
                    : Effect.flatMap(
                          Effect.forkIn(
                              control.pipe(
                                  Effect.flatMap((replica) =>
                                      replica.actions.apply({
                                          id: crypto.randomUUID(),
                                          name: "updatePins",
                                          parameters: { change },
                                      })
                                  ),
                                  Effect.asVoid
                              ),
                              owner,
                              { startImmediately: true }
                          ),
                          Fiber.join
                      )
            )
        );
    const families = new Map<string, BoundPins<PinInputs>>();
    yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
            for (const family of families.values()) await family.collection.cleanup({ dependents: true });
            families.clear();
        })
    );
    const bind = <Inputs extends PinInputs>(descriptor: PinDescriptor<Inputs>): BoundPins<Inputs> => {
        const definition = pinDefinitionKey(descriptor);
        const key = JSON.stringify([descriptor.name, definition]);
        const previous = families.get(key);
        if (previous) return previous as BoundPins<Inputs>;
        const write = (inputs?: PinInputs): PinWrite => ({ ...descriptor, inputs: inputs ?? {} });
        const family: BoundPins<PinInputs> = {
            collection: createLiveQueryCollection({
                id: `${collection.id}:${key}`,
                autoIndex: "eager",
                defaultIndexType: BasicIndex,
                query: (q) =>
                    q
                        .from({ pin: collection })
                        .where(({ pin }) =>
                            and(eq(pin.name, descriptor.name), eq(pin.definition, definition))
                        )
                        .select(({ pin }) => ({
                            id: pin.id,
                            name: pin.name,
                            definition: pin.definition,
                            query: pin.query,
                            inputs: pin.inputs,
                            attachments: pin.attachments,
                            generation: pin.generation,
                            ready: pin.ready,
                            error: pin.error,
                        })),
                getKey: (pin) => pin.id,
                // DB adds virtual columns to live-query rows. The public view keeps
                // the validated Pin shape, narrowed to this descriptor's inputs.
            }) as unknown as BoundPins<PinInputs>["collection"],
            id: (inputs) => pinRecordKey(write(inputs)),
            set: (inputs) => update({ set: [write(inputs)] }),
            remove: (inputs) => update({ remove: [pinRecordKey(write(inputs))] }),
            update: (change) =>
                update({
                    set: change.set?.map(write),
                    remove: change.remove?.map((input) => pinRecordKey(write(input))),
                }),
            clear: () => update({ clearName: descriptor.name }),
        };
        families.set(key, family);
        return family as BoundPins<Inputs>;
    };
    const pins = Object.assign(bind, {
        collection,
        remove: (id: string) => update({ remove: [id] }),
        clear: (name: string) => update({ clearName: name }),
    }) satisfies OntologyPins;
    const system: OntologySystem = {
        liveQuery: makeLiveQuery(control, owner, captured, () => systemOntology),
        objects: { Pin: collection, Replica: replicaCollection },
        actions: { updatePins: ({ change }) => update(change) },
        functions: {
            replicaUsage: () =>
                Effect.runPromiseWith(captured)(
                    control.pipe(
                        Effect.flatMap((replica) => replica.executeFunction(REPLICA_USAGE_QUERY, {})),
                        Effect.flatMap(Schema.decodeUnknownEffect(ReplicaUsageSchema)),
                        Effect.scoped
                    )
                ),
        },
    };
    return { pins, system };
});

export type { PinRecord, ReplicaStatusRecord, ReplicaUsage } from "@party-stack/ontology-replica";
