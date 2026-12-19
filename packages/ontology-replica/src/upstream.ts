import { Context } from "effect";
import type { ConnectionMonitor } from "@party-stack/connect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
export interface ReplicaUpstreamService {
    readonly backend: OntologyBackendService;
    readonly authentication?: ConnectionMonitor;
}
/** Acquired upstream capabilities. Platform storage remains supplied by Runtime. */
export class ReplicaUpstream extends Context.Service<ReplicaUpstream, ReplicaUpstreamService>()(
    "@party-stack/ontology-replica/ReplicaUpstream"
) {}
