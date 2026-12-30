import { Cause, Clock, Effect, Queue, Schema } from "effect";
import { Socket } from "effect/socket";
import { createFoundryWebSocket } from "../../network.js";
import { bigIntToUuid, convertSubscriptionMessage, errorReason, serializeRequest } from "../protocol.js";
import { WatcherError } from "./model.js";
import type { OntologyClient } from "../../client.js";
import type { ObjectSetSubscription, ObjectSetSubscriptionsMessage } from "../types.js";
import type { StreamMessage } from "@osdk/foundry.ontologies";

export interface WatcherConnectionOptions {
    readonly client: OntologyClient;
    readonly changes: Queue.Queue<void>;
    readonly desired: () => ObjectSetSubscription[];
    readonly publish: (message: ObjectSetSubscriptionsMessage) => Effect.Effect<void>;
    readonly heartbeatMs: number;
    readonly responseTimeoutMs: number;
}

const ResponseSchema = Schema.Union([
    Schema.Struct({ type: Schema.Literal("success"), id: Schema.String }),
    Schema.Struct({ type: Schema.Literal("qos") }),
    Schema.Struct({ type: Schema.Literal("error"), errors: Schema.optional(Schema.Array(Schema.Unknown)) }),
]);
const MessageSchema = Schema.Union([
    Schema.Struct({
        type: Schema.Literal("subscribeResponses"),
        id: Schema.String,
        responses: Schema.Array(ResponseSchema),
    }),
    Schema.Struct({
        type: Schema.Literal("objectSetChanged"),
        id: Schema.String,
        updates: Schema.Array(
            Schema.Union([
                Schema.Struct({
                    type: Schema.Literal("object"),
                    state: Schema.Literals(["ADDED_OR_UPDATED", "REMOVED"]),
                    object: Schema.StructWithRest(
                        Schema.Struct({
                            __primaryKey: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
                        }),
                        [Schema.Record(Schema.String, Schema.Unknown)]
                    ),
                }),
                Schema.Struct({
                    type: Schema.Literal("reference"),
                    objectType: Schema.String,
                    primaryKey: Schema.Record(Schema.String, Schema.Unknown),
                    property: Schema.String,
                    value: Schema.Unknown,
                }),
            ])
        ),
    }),
    Schema.Struct({ type: Schema.Literal("refreshObjectSet"), id: Schema.String, objectType: Schema.String }),
    Schema.Struct({
        type: Schema.Literal("subscriptionClosed"),
        id: Schema.String,
        cause: Schema.optional(Schema.Unknown),
    }),
]);
type Frame = { type: "close" | "desired" | "tick" } | { type: "message"; data: string };

const safelyClose = (socket: WebSocket) => {
    try {
        socket.close();
    } catch {
        /* A failed or closing socket already has no usable session. */
    }
};

/** Open a socket from a Promise, closing it if it arrives after the open was cancelled. */
const openSocket = (create: () => Promise<WebSocket>) =>
    Effect.callback<WebSocket, Socket.SocketError>((resume) => {
        let cancelled = false;
        void Promise.resolve()
            .then(create)
            .then(
                (socket) => {
                    if (cancelled) safelyClose(socket);
                    else resume(Effect.succeed(socket));
                },
                (cause) => {
                    if (!cancelled)
                        resume(
                            Effect.fail(
                                new Socket.SocketError({
                                    reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
                                })
                            )
                        );
                }
            );
        return Effect.sync(() => {
            cancelled = true;
        });
    });

/**
 * A socket through the client's `createWebSocket`, or one authenticated with its token
 * provider when it has none. Effect's Socket reads and writes it.
 */
const clientSocket =
    (client: OntologyClient) =>
    (url: string): Effect.Effect<Socket.Socket> => {
        const create = client.createWebSocket ?? createFoundryWebSocket(client);
        // Opening stays interruptible: a socket that arrives after cancellation is closed by openSocket.
        return Socket.fromWebSocket(
            Effect.uninterruptibleMask((restore) =>
                Effect.tap(restore(openSocket(() => create(url))), (socket) =>
                    Effect.addFinalizer(() => Effect.sync(() => safelyClose(socket)))
                )
            ),
            { disableReconnects: true }
        );
    };

/** Why a socket failed to open: the egress's failure when it has one, such as an expired login. */
const openFailure = (error: Socket.SocketError) =>
    new WatcherError({
        reason: "Open",
        cause: error.reason._tag === "SocketOpenError" ? error.reason.cause : error,
    });

const decoder = new TextDecoder();

// Only the handshake differs. Both paths use the same registration,
// heartbeat, reconnect and frame handling below.
const openChannel = Effect.fnUntraced(function* (client: OntologyClient, url: string) {
    if (client.openWebSocket) {
        const peer = yield* client
            .openWebSocket(url)
            .pipe(Effect.mapError((cause) => new WatcherError({ reason: "Open", cause })));
        return {
            pull: Effect.suspend(() => peer.receive()).pipe(
                Effect.flatMap((chunk) =>
                    chunk === null
                        ? Effect.fail(new WatcherError({ reason: "Closed" }))
                        : Effect.succeed([chunk] as const)
                )
            ),
            write: (text: string) => peer.send(text),
        };
    }
    const socket = yield* clientSocket(client)(url);
    const reader = yield* socket.reader.pipe(Effect.mapError(openFailure));
    const writer = yield* socket.writer;
    return { pull: reader.pull, write: (text: string) => writer.write(text) };
});

export const runWatcherConnection = Effect.fn("ObjectSetWatcher.connection")(function* (
    options: WatcherConnectionOptions
) {
    const { client, changes, desired, publish, heartbeatMs: heartbeat, responseTimeoutMs: timeout } = options;
    const url = new URL(
        `/api/v2/ontologySubscriptions/ontologies/${encodeURIComponent(client.ontologyRid)}/streamSubscriptions`,
        client.baseUrl
    );
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    const channel = yield* openChannel(client, url.toString());
    const frames = yield* Queue.bounded<Frame, WatcherError>(256);
    yield* Effect.addFinalizer(() => Queue.shutdown(frames));
    const put = (frame: Frame) => {
        if (!Queue.offerUnsafe(frames, frame))
            Queue.failCauseUnsafe(frames, Cause.fail(new WatcherError({ reason: "Overflow" })));
    };
    yield* Effect.forkScoped(
        Effect.forever(
            Effect.flatMap(channel.pull, (chunks) =>
                Effect.sync(() => {
                    for (const chunk of chunks)
                        put({
                            type: "message",
                            data: typeof chunk === "string" ? chunk : decoder.decode(chunk),
                        });
                })
            )
        ).pipe(Effect.catch(() => Effect.sync(() => put({ type: "close" }))))
    );
    yield* Effect.forkScoped(
        Effect.forever(
            Effect.gen(function* () {
                yield* Queue.take(changes);
                yield* Queue.offer(frames, { type: "desired" });
            })
        )
    );
    yield* Effect.forkScoped(
        Effect.forever(
            Effect.gen(function* () {
                yield* Effect.sleep(Math.min(1000, heartbeat, timeout));
                yield* Queue.offer(frames, { type: "tick" });
            })
        )
    );
    let requestId = 0n;
    let pending: { id: string; requests: ObjectSetSubscription[]; sent: number } | undefined;
    let lastSent = 0;
    let dirty = false;
    let mapping = new Map<string, string>();
    let last: readonly ObjectSetSubscription[] | undefined;
    const send = Effect.fnUntraced(function* (renew = false) {
        if (pending) {
            dirty = true;
            return;
        }
        const requests = desired();
        if (!requests.length) return yield* new WatcherError({ reason: "Closed" });
        // Demand may change while opening the socket or waiting for the
        // provider to acknowledge. A queued notification can already be
        // covered by the complete list we sent. Heartbeats always renew it.
        dirty = false;
        if (!renew && last?.length === requests.length && requests.every((r, i) => last?.[i]?.id === r.id))
            return;
        last = requests;
        const id = ++requestId;
        lastSent = yield* Clock.currentTimeMillis;
        pending = { id: bigIntToUuid(id), requests, sent: lastSent };
        yield* channel
            .write(serializeRequest(id, requests))
            .pipe(Effect.mapError((cause) => new WatcherError({ reason: "Closed", cause })));
    });
    yield* send();
    for (;;) {
        const frame = yield* Queue.take(frames);
        if (frame.type === "close") return yield* new WatcherError({ reason: "Closed" });
        if (frame.type === "desired") {
            yield* send();
            continue;
        }
        if (frame.type === "tick") {
            const now = yield* Clock.currentTimeMillis;
            if (pending && now - pending.sent >= timeout)
                return yield* new WatcherError({ reason: "Timeout" });
            if (!pending && now - lastSent >= heartbeat) yield* send(true);
            continue;
        }
        if (frame.type !== "message") continue;
        const message = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(MessageSchema)(JSON.parse(frame.data)),
            catch: (cause) => new WatcherError({ reason: "Protocol", cause }),
        });
        if (message.type === "subscribeResponses") {
            if (!pending || message.id !== pending.id) continue;
            if (message.responses.length !== pending.requests.length)
                return yield* new WatcherError({ reason: "Protocol" });
            const next = new Map<string, string>();
            let qos = false;
            for (const [index, response] of message.responses.entries()) {
                const target = pending.requests[index]!.id;
                if (response.type === "success") next.set(response.id, target);
                else if (response.type === "qos") qos = true;
                yield* publish({
                    type: "state",
                    updates: [
                        {
                            subscriptionId: target,
                            status: response.type === "success" ? "open" : response.type,
                            ...(response.type === "error"
                                ? { reason: errorReason(response.errors) }
                                : response.type === "qos"
                                  ? { reason: { message: "Foundry asked clients to reduce subscriptions." } }
                                  : {}),
                        },
                    ],
                });
            }
            mapping = next;
            pending = undefined;
            if (qos) return yield* new WatcherError({ reason: "QoS" });
            if (dirty) yield* send();
        } else {
            const update = convertSubscriptionMessage(message as StreamMessage, mapping);
            if (!update) continue;
            yield* publish(update);
        }
    }
});
