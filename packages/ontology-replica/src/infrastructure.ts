/** Server composition adapters; authorization belongs to the enclosing server. */
import { replicaController } from "./internal.js";
export { pendingActionCommand } from "./systemOntology.js";
export { replicaBackend } from "./internal.js";
import { kernelSessions } from "./parent.js";
import { makeCachedProxy as cachedProxy } from "./proxy.js";
import type { ReplicaService } from "./service.js";
/** Only the enclosing server should grant a peer access to a replica's lease. */
export function replicaSessions(replica: ReplicaService) {
    const sessions = kernelSessions(replicaController(replica));
    return { ...sessions, speculative: { ...sessions.speculative, outbox: replica.outbox } };
}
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
