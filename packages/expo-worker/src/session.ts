import { makeChannel, type Frame } from "./channel.js";

interface NativeWorker {
    postMessage(message: Frame): void;
    terminate(): void;
    onmessage: ((event: { data: Frame }) => void) | null;
    onerror: ((event: { message?: string }) => void) | null;
    onmessageerror: ((event: { message?: string }) => void) | null;
}
export interface WorkerStartup<C> {
    configuration: C;
    create(): NativeWorker | Promise<NativeWorker>;
    startupTimeoutMs?: number;
    shutdownTimeoutMs?: number;
}

function deadline<T>(promise: Promise<T>, ms: number, message: string) {
    let timeout: ReturnType<typeof setTimeout>;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error(message)), ms);
        }),
    ]).finally(() => clearTimeout(timeout));
}

/** Startup includes resolving the worker source and installing the child port. */
export async function openWorker<Send, Receive, C>(options: WorkerStartup<C>) {
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let worker: NativeWorker | undefined;
    let terminated = false;
    let closing: Promise<void> | undefined;
    const channel = makeChannel<Send, Receive>((frame) => worker!.postMessage(frame));
    function stop(reason: Error) {
        if (terminated) return;
        terminated = true;
        ready.reject(reason);
        closed.resolve();
        if (worker) {
            worker.onmessage = worker.onerror = worker.onmessageerror = null;
            worker.terminate();
        }
        channel.fail(reason);
    }
    async function start() {
        const child = await options.create();
        if (terminated) return child.terminate();
        worker = child;
        child.onerror = child.onmessageerror = (event) => stop(new Error(event.message ?? "Worker failed."));
        child.onmessage = ({ data }) => {
            try {
                switch (data.kind) {
                    case "ready":
                        ready.resolve();
                        break;
                    case "data":
                        channel.receive(data.message as Receive);
                        break;
                    case "error":
                        stop(new Error(data.message));
                        break;
                    case "closed":
                        stop(new Error("Worker exited."));
                        break;
                }
            } catch (cause) {
                stop(cause instanceof Error ? cause : new Error(String(cause)));
            }
        };
        child.postMessage({ kind: "start", configuration: options.configuration });
    }
    try {
        await deadline(
            Promise.all([start(), ready.promise]),
            options.startupTimeoutMs ?? 30000,
            "Worker startup timed out."
        );
    } catch (cause) {
        stop(cause instanceof Error ? cause : new Error(String(cause)));
        throw cause;
    }
    return {
        port: channel.port,
        /** @deprecated Use port. */
        endpoint: channel.port,
        closed: closed.promise,
        close() {
            return (closing ??= (async () => {
                if (terminated) return;
                try {
                    worker!.postMessage({ kind: "shutdown" });
                    await deadline(
                        closed.promise,
                        options.shutdownTimeoutMs ?? 5000,
                        "Worker shutdown timed out."
                    );
                } finally {
                    stop(new Error("Worker closed."));
                }
            })());
        },
    };
}
