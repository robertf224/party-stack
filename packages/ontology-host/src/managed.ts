import { BackendError } from "@party-stack/ontology-backend";
import {
    makeReplicaPartitionCatalog,
    type RegisteredReplica,
    type ReplicaRegistration,
    type StoredReplicaPartition,
} from "@party-stack/ontology-replica/registry";
import { Effect, Scope } from "effect";
import { makeAddressMatcher, normalizePath, type AddressParams } from "./address.js";
import { makeInstancePool } from "./pool.js";
import { upstreamReplicaRegistration, type UpstreamReplicaRegistration } from "./upstream.js";
import type { ReplicaService, PinRecord } from "@party-stack/ontology-replica";
import type { Runtimes } from "@party-stack/runtime";

export type ManagedReplica =
    | Omit<ReplicaRegistration, "source" | "bootstrap" | "referenceKey">
    | UpstreamReplicaRegistration;
type Load<R> = Effect.Effect<ManagedReplica, BackendError, R | Scope.Scope>;
type Declaration<R, Path extends string> =
    | ManagedReplica
    | Load<R>
    | ((params: AddressParams<Path>) => Load<R>);

export interface ReplicaHost {
    readonly get: (name: string) => Effect.Effect<RegisteredReplica, BackendError, Scope.Scope>;
    readonly invalidate: (name: string) => Effect.Effect<void, BackendError>;
    readonly forget: (name: string) => Effect.Effect<void, BackendError>;
    readonly partitions: Effect.Effect<readonly StoredReplicaPartition[], BackendError>;
    readonly syncOnce: (
        name: string,
        settings?: { readonly revalidate?: boolean }
    ) => Effect.Effect<{ readonly pins: readonly PinRecord[] }, BackendError>;
}

/** A device or worker can own local replicas without serving RPC. Partition
 * names are stable across restarts and independent of how a client connects.
 * A check-in uses the same owner as interactive reads and can reopen it cold. */
export const makeReplicaHost = Effect.fn("Host.replicas")(function* <
    R = never,
    const Names extends string = string,
>(options: {
    readonly scope?: string;
    readonly idleRetentionMs?: number;
    readonly resolve: ((name: string) => Load<R>) | { readonly [Name in Names]: Declaration<R, Name> };
}): Effect.fn.Return<ReplicaHost, BackendError, R | Runtimes | Scope.Scope> {
    const store = yield* makeReplicaPartitionCatalog(options.scope);
    const resolve = options.resolve;
    const dynamic = typeof resolve === "function" ? resolve : undefined;
    const match = yield* makeAddressMatcher<Declaration<R, string>>(
        typeof resolve === "function" ? {} : (resolve as Record<string, Declaration<R, string>>)
    );
    const address = (name: string) => Effect.map(match(name), (route) => route?.key ?? normalizePath(name));
    const open = Effect.fnUntraced(function* (name: string) {
        let declaration: ManagedReplica;
        if (dynamic) declaration = yield* dynamic(name);
        else {
            const route = yield* match(name);
            if (!route)
                return yield* new BackendError({
                    operation: "host.resolve",
                    kind: "NotFound",
                    retryable: false,
                    message: "Unknown replica.",
                });
            const factory = route.factory;
            declaration =
                typeof factory === "function"
                    ? yield* factory(route.params)
                    : Effect.isEffect(factory)
                      ? yield* factory
                      : factory;
        }
        const registration =
            "upstream" in declaration
                ? yield* upstreamReplicaRegistration(name, declaration, store)
                : declaration;
        return yield* store.open(name, registration);
    });
    const pool = yield* makeInstancePool(open, options);
    const get = (name: string) => Effect.flatMap(address(name), pool.get);
    return {
        get,
        invalidate: (name: string) => Effect.flatMap(address(name), (key) => pool.invalidate(key)),
        forget: (name: string) =>
            Effect.flatMap(address(name), (key) => pool.invalidate(key, store.forget(key))),
        partitions: store.partitions,
        syncOnce: (name: string, settings?: { readonly revalidate?: boolean }) =>
            Effect.scoped(
                Effect.flatMap(get(name), ({ replica }: { replica: ReplicaService }) =>
                    Effect.gen(function* () {
                        yield* settings?.revalidate ? replica.revalidate : replica.syncOnce;
                        return { pins: yield* replica.demand.pins.list };
                    })
                )
            ),
    };
});
