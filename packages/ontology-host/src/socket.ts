import { Cause, Deferred, Effect, Queue } from "effect";
import { failure } from "./deployments.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { EffectWebSocketChannel, WebSocketMessage } from "@party-stack/ontology-spec";

type Socket = EffectWebSocketChannel<BackendError>;
const failed = () => failure("Unavailable", "WebSocket unavailable.");
const limit = 8 * 1024 * 1024;
const size = (data: WebSocketMessage) => (typeof data === "string" ? data.length * 2 : data.byteLength);

export function closeNativeSocket(socket: WebSocket) {
    try {
        if (socket.readyState < 2) socket.close();
    } catch {
        // A released or disconnected transport may already be gone.
    }
}

/** No URL, subprotocol, close reason, event target or driver error crosses
 * the provider boundary. Keep both queued frames and retained bytes bounded. */
export const socketChannel = Effect.fnUntraced(function* (socket: WebSocket, signal: AbortSignal) {
    const opened = yield* Deferred.make<void, BackendError>();
    const queue = yield* Queue.bounded<WebSocketMessage, BackendError | null>(64);
    let bytes = 0;
    let stopped = false;
    let broken = false;
    const ready = () => Deferred.doneUnsafe(opened, Effect.void);
    const stop = (clean: boolean) => {
        if (stopped) return;
        stopped = true;
        broken = !clean;
        Deferred.doneUnsafe(opened, Effect.fail(failed()));
        Queue.failCauseUnsafe(queue, Cause.fail(clean ? null : failed()));
        socket.removeEventListener("open", ready);
        socket.removeEventListener("message", message);
        socket.removeEventListener("close", end);
        socket.removeEventListener("error", error);
        signal.removeEventListener("abort", error);
        closeNativeSocket(socket);
        if (!clean) Queue.shutdownUnsafe(queue);
    };
    const error = () => stop(false);
    const end = (event: CloseEvent) => stop(event.wasClean || event.code === 1000);
    const message = (event: MessageEvent<unknown>) => {
        const value = event.data;
        const frame =
            typeof value === "string"
                ? value
                : value instanceof ArrayBuffer
                  ? new Uint8Array(value)
                  : undefined;
        if (frame === undefined || (bytes += size(frame)) > limit || !Queue.offerUnsafe(queue, frame))
            error();
    };
    // A clean peer close leaves preceding frames readable. A local close
    // releases the grant and must discard even previously buffered frames.
    const close = () =>
        Effect.sync(() => {
            stop(true);
            Queue.shutdownUnsafe(queue);
        });
    yield* Effect.addFinalizer(close);
    yield* Effect.try({
        try: () => {
            if (signal.aborted || socket.readyState > 1) throw failed();
            socket.binaryType = "arraybuffer";
            socket.addEventListener("open", ready);
            socket.addEventListener("message", message);
            socket.addEventListener("error", error);
            socket.addEventListener("close", end);
            signal.addEventListener("abort", error, { once: true });
            if (socket.readyState === 1) ready();
        },
        catch: failed,
    });
    yield* Deferred.await(opened).pipe(Effect.onInterrupt(close));
    const channel: Socket = {
        send: (data) =>
            Effect.try({
                try: () => {
                    if (
                        stopped ||
                        socket.readyState !== 1 ||
                        (typeof data !== "string" && !(data instanceof Uint8Array)) ||
                        size(data) + socket.bufferedAmount > limit
                    )
                        throw failed();
                    socket.send(typeof data === "string" ? data : new Uint8Array(data));
                },
                catch: failed,
            }),
        receive: () =>
            Queue.take(queue).pipe(
                Effect.flatMap((data) => {
                    bytes -= size(data);
                    return broken ? Effect.fail(failed()) : Effect.succeed(data);
                }),
                Effect.catch((err) => (err === null ? Effect.succeed(null) : Effect.fail(err)))
            ),
        close,
    };
    return channel;
});

/** A receive can wait for arbitrary time. Check on both sides of the wait
 * without holding a host admission lock while idle. */
export function guardSocket(
    socket: Socket,
    guard: <A>(work: Effect.Effect<A, BackendError>) => Effect.Effect<A, BackendError>
): Socket {
    const close = () => Effect.ignore(socket.close());
    return Object.freeze({
        send: (message: WebSocketMessage) =>
            guard(Effect.suspend(() => socket.send(message))).pipe(Effect.onError(close)),
        receive: () =>
            guard(Effect.void).pipe(
                Effect.andThen(() => socket.receive()),
                Effect.tap(() => guard(Effect.void)),
                Effect.onError(close)
            ),
        close: socket.close,
    });
}
