import type { BackendError, ConnectionState, ConnectionStatus } from "@party-stack/ontology-backend";
import type { Effect } from "effect";
export {
    ConnectionStateSchema,
    type ConnectionState,
    type ConnectionStatus,
    type ConnectionMonitor,
    type ConnectionLifecycle,
} from "@party-stack/ontology-backend";

export interface ConnectionEgressHandlers {
    fetch(request: Request): Effect.Effect<Response, BackendError>;
    createWebSocket(url: string | URL, protocols?: string | string[]): Effect.Effect<WebSocket, BackendError>;
}

export interface ConnectionEgress {
    fetch(input: RequestInfo | URL, init?: RequestInit): Effect.Effect<Response, BackendError>;
    createWebSocket(url: string | URL, protocols?: string | string[]): Effect.Effect<WebSocket, BackendError>;
}

/** Serializable, reactive connection metadata and lifecycle state. */
export interface Connection<Status extends ConnectionStatus = ConnectionStatus> {
    userId: string;
    state: ConnectionState & { status: Status };
}
