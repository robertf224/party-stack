import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpClient } from "@party-stack/ontology-server/rpc/http";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { notesMutators } from "../ontology/mutators";
const requestedDeliveryStrategy = import.meta.env.DEV
    ? import.meta.env.VITE_NOTES_DELIVERY_STRATEGY
    : undefined;
const deliveryStrategy =
    requestedDeliveryStrategy === "snapshot" || requestedDeliveryStrategy === "incremental"
        ? requestedDeliveryStrategy
        : "auto";
export const notesServer = makeReplicaHost({
    resolve: {
        notes: () =>
            Effect.gen(function* () {
                const client = yield* makeOntologyHttpClient({
                    url: new URL("/api/ontology/rpc", globalThis.location.origin).href,
                }).pipe(Effect.provide(FetchHttpClient.layer));
                return {
                    mutators: notesMutators,
                    upstream: { client },
                    context: { userId: "device" },
                    namespace: "notes-v1",
                    // A new app definition clears only the cached types it changed; they
                    // sync again from the server, and queued edits are kept.
                    onDefinitionChange: "reset" as const,
                    demand: { idleRetentionMs: 30_000 },
                };
            }),
    },
}).pipe(
    Effect.flatMap((host) =>
        makeOntologyServer({
            enableRealtime: true,
            resolve: replicaResolver(host, { dangerouslyAllowInternalAccess: true, deliveryStrategy }),
        })
    )
);
