import { type Effect, Schema } from "effect";
import type { Socket } from "effect/socket";

export class WatcherError extends Schema.TaggedError<WatcherError>()("WatcherError", {
    reason: Schema.Literals(["Open", "Closed", "Protocol", "Overflow", "Timeout", "QoS"]),
    cause: Schema.optional(Schema.Defect()),
}) {}
export interface WatcherOptions {
    readonly heartbeatMs?: number;
    readonly responseTimeoutMs?: number;
    readonly retryDelayMs?: number;
    /**
     * Open the subscription socket, such as a connection egress's `socket` view. Defaults to the
     * client's `createWebSocket`, or one authenticated with its token provider.
     */
    readonly socket?: (url: string) => Effect.Effect<Socket.Socket>;
}
