import { BackendError } from "@party-stack/ontology-backend";
import { DbClient } from "@tanstack/db";
import { Effect, Exit, Scope } from "effect";
import { replicatedCollectionOptions } from "./collections.js";
import { ontologyCollectionDependency, type OntologyCollectionResolver } from "./descriptors.js";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { OntologyObject } from "@party-stack/ontology-spec";

/** A client owns its collections. It borrows the caller's replica, so
 * releasing one client never closes the underlying ontology or its other views. */
export const makeTanStackDb = Effect.fn("TanStackDb.open")(function* (replica: ReplicaService) {
    const owner = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const resolve: OntologyCollectionResolver = (id, objectType, localOnly) => {
        const object = replica.ir.objectTypes.find((item) => item.name === objectType);
        if (owner.state._tag === "Closed" || !object)
            throw new BackendError({
                operation: "tanstack.collection",
                kind: "InvalidRequest",
                retryable: false,
                message: object ? "Collection client is closed." : `Unknown object type: ${objectType}.`,
            });
        return Effect.runSyncWith(context)(
            Scope.provide(
                replicatedCollectionOptions({
                    id,
                    replica,
                    objectType,
                    localOnly,
                    getKey: (row: OntologyObject) => row[object.primaryKey] as string | number,
                }),
                owner
            )
        );
    };
    return yield* Effect.acquireRelease(
        Effect.sync(() => new DbClient({ [ontologyCollectionDependency]: resolve })),
        (client) => Effect.promise(() => client.cleanup())
    );
});

/** Open once per view. Pass client to DbProvider. Call cleanup before closing the view. */
export function createTanStackDb(view: { readonly replica: ReplicaService }) {
    const scope = Effect.runSync(Scope.make());
    const client = Effect.runSync(Scope.provide(makeTanStackDb(view.replica), scope));
    return { client, cleanup: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}
