import { makeChannel, type Frame, type WorkerPort } from "./channel.js";
import { installChildPort } from "./child.js";

interface ChildGlobal {
    postMessage(value: Frame): void;
    onmessage: ((event: { data: Frame }) => void) | null;
}
export function runExpoWorker<Config, Send = unknown, Receive = unknown>(
    run: (
        config: Config,
        port: WorkerPort<Send, Receive>,
        signal: AbortSignal,
        ready: () => void
    ) => Promise<void>,
    scope = globalThis as unknown as ChildGlobal
) {
    if (scope === (globalThis as unknown as ChildGlobal) && typeof scope.postMessage !== "function") {
        installChildPort();
    }
    const channel = makeChannel<Send, Receive>((frame) => scope.postMessage(frame));
    const controller = new AbortController();
    let started = false;
    scope.onmessage = ({ data }) => {
        if (data.kind === "shutdown") return controller.abort();
        if (data.kind === "data") {
            try {
                channel.receive(data.message as Receive);
            } catch (cause) {
                scope.postMessage({
                    kind: "error",
                    message: cause instanceof Error ? (cause.stack ?? cause.message) : String(cause),
                });
                controller.abort();
            }
        }
        if (data.kind !== "start" || started) return;
        started = true;
        let readySent = false;
        const ready = () => {
            if (readySent || controller.signal.aborted) return;
            readySent = true;
            scope.postMessage({ kind: "ready" });
        };
        void Promise.resolve()
            .then(() => run(data.configuration as Config, channel.port, controller.signal, ready))
            .catch((cause) => {
                if (!controller.signal.aborted)
                    scope.postMessage({
                        kind: "error",
                        message: cause instanceof Error ? (cause.stack ?? cause.message) : String(cause),
                    });
            })
            .finally(() => {
                scope.onmessage = null;
                scope.postMessage({ kind: "closed" });
            });
    };
}
