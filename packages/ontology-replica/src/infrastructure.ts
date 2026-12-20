/** Server composition adapters; authorization belongs to the enclosing server. */
import { replicaController } from "./internal.js";
export { pendingActionCommand } from "./systemOntology.js";
export { replicaBackend } from "./internal.js";
import { speculativeReplication } from "./parent.js";
import { makeCachedProxy as cachedProxy } from "./proxy.js";
import type { ReplicaService } from "./service.js";
import type { SpeculativeReplication } from "@party-stack/ontology-backend";
/** Session operations for server composition. The server owns authorization and endpoint identity. */
export const replicaStateSource = (replica: ReplicaService): SpeculativeReplication => {
    return { ...speculativeReplication(replicaController(replica)), outbox: replica.outbox };
};
export const makeCachedProxy = (
    options: Omit<Parameters<typeof cachedProxy>[0], "replica" | "context"> & {
        readonly replica: ReplicaService;
    }
) =>
    cachedProxy({
        ...options,
        context: options.replica.context,
        replica: replicaController(options.replica),
    });
