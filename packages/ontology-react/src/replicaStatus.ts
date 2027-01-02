"use client";
import { systemQuery } from "@party-stack/ontology";
import { useOntology } from "./context.js";
import { useLiveSuspenseQuery } from "./liveQuery.js";
import type { ReplicaStatusRecord } from "@party-stack/ontology";

/**
 * The status of the replica this view's data syncs through (the server's, for a view over another
 * server): whether it reaches its source, its sign-in, its last sync and its definition. Reads the
 * view's system ontology (`Replica`) and suspends until it has loaded, so
 * `undefined` means the endpoint reports no replica, not that it is still loading.
 */
export function useReplicaStatus(): ReplicaStatusRecord | undefined {
    const ontology = useOntology();
    const { data } = useLiveSuspenseQuery(
        ontology.system.liveQuery(systemQuery.from({ replica: "Replica" }))
    );
    return data[0];
}
