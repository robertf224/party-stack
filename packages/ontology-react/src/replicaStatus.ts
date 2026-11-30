"use client";
import { useLiveSuspenseQuery } from "@tanstack/react-db";
import { useOntology } from "./context.js";
import type { ReplicaStatusRecord } from "@party-stack/ontology";

/**
 * The status of the replica this view's data syncs through (the server's, for a view over another
 * server): whether it reaches its source, its sign-in, its last sync and its definition. Reads the
 * view's system ontology (`ontology.system.objects.Replica`) and suspends until it has loaded, so
 * `undefined` means the endpoint reports no replica, not that it is still loading.
 */
export function useReplicaStatus(): ReplicaStatusRecord | undefined {
    const ontology = useOntology();
    const { data } = useLiveSuspenseQuery((q) => q.from({ replica: ontology.system.objects.Replica }));
    return data[0] as ReplicaStatusRecord | undefined;
}
