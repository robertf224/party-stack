import { toWebEgress, type ConnectionEgress } from "@party-stack/connect";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";

export interface FoundryConnection {
    readonly baseUrl: string;
    /** A device connection or the hosted grant obtained in this user's view. */
    readonly egress: ConnectionEgress | OpenedEgress;
}

export const transport = ({ baseUrl, egress }: FoundryConnection) =>
    toWebEgress("webSocket" in egress ? { origin: new URL(baseUrl).origin, client: egress } : egress);
