export interface WorkerPort<Send, Receive> {
    postMessage(message: Send): void;
    subscribe(
        onMessage: (message: Receive) => void,
        onError: (error: Error) => void,
        accepts?: (message: Receive) => boolean
    ): () => void;
}
export type Frame<T = unknown> =
    | { kind: "start"; configuration: unknown }
    | { kind: "ready" | "shutdown" | "closed" }
    | { kind: "error"; message: string }
    | { kind: "data"; message: T };

export function makeChannel<Send, Receive>(post: (frame: Frame<Send>) => void) {
    const listeners = new Set<{
        receive(value: Receive): void;
        error(reason: Error): void;
        accepts?: (message: Receive) => boolean;
    }>();
    let pending: { message: Receive; size: number }[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    function fail(reason: Error) {
        if (failure) return;
        failure = reason;
        pending = [];
        for (const listener of listeners) listener.error(reason);
        listeners.clear();
    }
    function receive(message: Receive) {
        if (failure) return;
        let delivered = false;
        for (const listener of listeners) {
            if (listener.accepts && !listener.accepts(message)) continue;
            delivered = true;
            listener.receive(message);
        }
        if (!delivered) {
            // Only the short handoff before subscription is buffered. Account for
            // binary payloads, which JSON normally represents as empty objects.
            let size = 0;
            const json = JSON.stringify(message, (_, value) => {
                if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
                    size += value.byteLength;
                    return null;
                }
                return value;
            });
            size += (json?.length ?? 0) * 2;
            if (pending.length >= 64 || bytes + size > 1024 * 1024)
                throw new Error("Worker receive buffer is full.");
            bytes += size;
            pending.push({ message, size });
        }
    }
    const port: WorkerPort<Send, Receive> = {
        postMessage(message) {
            if (failure) throw failure;
            post({ kind: "data", message });
        },
        subscribe(receive, error, accepts) {
            if (failure) {
                error(failure);
                return () => {};
            }
            const listener = { receive, error, accepts };
            listeners.add(listener);
            const queued: Receive[] = [];
            pending = pending.filter(({ message, size }) => {
                if (accepts && !accepts(message)) return true;
                bytes -= size;
                queued.push(message);
                return false;
            });
            for (const message of queued) receive(message);
            return () => {
                listeners.delete(listener);
            };
        },
    };
    return { fail, port, receive };
}
