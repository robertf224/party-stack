import { BackendError } from "@party-stack/ontology-backend";
import {
    makeReplica,
    pinMutators,
    systemOntology,
    pinRecordKey,
    pinDefinitionKey,
    type PinRecord,
    type PinWrite,
    type ReplicaStatusRecord,
    type PendingActionRecord,
    type ReplicaUsage,
    REPLICA_USAGE_QUERY,
    ReplicaUsageSchema,
} from "@party-stack/ontology-replica";
import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import { and, eq, queryBuilder, compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Runtime } from "@party-stack/runtime";
import { Effect, Fiber, Scope, Schema } from "effect";
import { makeLiveQuery } from "./liveQuery.js";
import type { OntologyReplica, LiveQuery } from "./OntologyReplica.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryInputs } from "@party-stack/ontology-spec/query";

/** Typed queries for the small public control ontology. Its PendingAction
 * rows cannot address the private request parameters of the owning view. */
export const systemQuery = queryBuilder<{
    objectTypes: {
        Pin: { primaryKey: "id"; properties: { [P in keyof PinRecord]: PinRecord[P] } };
        Replica: {
            primaryKey: "id";
            properties: { [P in keyof ReplicaStatusRecord]: ReplicaStatusRecord[P] };
        };
        PendingAction: { primaryKey: "id"; properties: PendingActionRecord };
    };
    actionTypes: {};
    functions: {};
}>();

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
    readonly entries: LiveQuery<PinRecord<Inputs>[]>;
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
    readonly entries: LiveQuery<PinRecord[]>;
    readonly remove: (id: string) => Promise<void>;
    readonly clear: (name: string) => Promise<void>;
}

/**
 * A view's system ontology, with its downloads (`Pin`, changed with `updatePins`; `pins`
 * is the convenience API over them) and one `Replica` row (key `"replica"`), the status of the
 * replica the view's data syncs through. That is the server's replica for a view over another
 * server, otherwise the view's own.
 */
export interface OntologySystem {
    /** Query this view's control replica, including redacted PendingAction rows. */
    readonly liveQuery: OntologyReplica["liveQuery"];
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
    const liveQuery = makeLiveQuery(control, owner, captured, () => systemOntology);
    const allPins = systemQuery.from({ pin: "Pin" });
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
    yield* Effect.addFinalizer(() => Effect.sync(() => families.clear()));
    const bind = <Inputs extends PinInputs>(descriptor: PinDescriptor<Inputs>): BoundPins<Inputs> => {
        const definition = pinDefinitionKey(descriptor);
        const key = JSON.stringify([descriptor.name, definition]);
        const previous = families.get(key);
        if (previous) return previous as BoundPins<Inputs>;
        const write = (inputs?: PinInputs): PinWrite => ({ ...descriptor, inputs: inputs ?? {} });
        const family: BoundPins<PinInputs> = {
            entries: liveQuery(
                allPins.where(({ pin }) => and(eq(pin.name, descriptor.name), eq(pin.definition, definition)))
            ),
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
        entries: liveQuery(allPins),
        remove: (id: string) => update({ remove: [id] }),
        clear: (name: string) => update({ clearName: name }),
    }) satisfies OntologyPins;
    const system: OntologySystem = {
        liveQuery,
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

export type {
    PinRecord,
    ReplicaStatusRecord,
    ReplicaUsage,
    PendingActionRecord,
} from "@party-stack/ontology-replica";
