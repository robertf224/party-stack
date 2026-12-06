import {
    NativeEventEmitter,
    NativeModules,
    Platform,
    TurboModuleRegistry,
    type TurboModule,
} from "react-native";
import { beginWorker, type WorkerStartup } from "./session.js";
import { decodeFrame, encodeFrame } from "./wire.js";
export type { WorkerPort } from "./channel.js";
export interface WorkerSource {
    readonly inline: string;
    readonly sourceUrl?: string;
}

interface NativeHost extends TurboModule {
    start(id: string, code: string): void;
    post(id: string, payload: string): void;
    stop(id: string): void;
    addListener(eventName: string): void;
    removeListeners(count: number): void;
}
type Child = Awaited<ReturnType<WorkerStartup<unknown>["create"]>>;
type Frame = Parameters<Child["postMessage"]>[0];

let nextWorker = 0;
function moduleForHost() {
    return TurboModuleRegistry.get<NativeHost>("PartyStackWorkerHost");
}
export const supportsExpoWorker = () =>
    (Platform.OS === "ios" || Platform.OS === "android") && !!moduleForHost();

interface WorkerOptions<C> {
    readonly configuration?: C;
    readonly name?: string;
    readonly startupTimeoutMs?: number;
    readonly shutdownTimeoutMs?: number;
}
/** Loads a worker's bundle; `signal` aborts when the worker is closed before it starts. */
type LoadSource = (signal: AbortSignal) => WorkerSource | Promise<WorkerSource>;

/** A dedicated Hermes session. Metro bundles the literal URL relative to its importing module. */
export class ExpoWorker<Send = unknown, Receive = unknown, C = unknown> {
    readonly port;
    readonly ready;
    readonly closed;
    readonly close;
    readonly name;

    constructor(url: URL | LoadSource, options: WorkerOptions<C> = {}) {
        if (typeof url !== "function")
            throw new Error(
                "Use new ExpoWorker(new URL('./entry.ts', import.meta.url)) with @party-stack/expo-worker/babel."
            );
        this.name = options.name ?? "";
        const session = beginWorker<Send, Receive, C | undefined>({
            configuration: options.configuration,
            startupTimeoutMs: options.startupTimeoutMs,
            shutdownTimeoutMs: options.shutdownTimeoutMs,
            create: (signal) => createNativeWorker(url, signal),
        });
        this.port = session.port;
        this.ready = session.ready;
        this.closed = session.closed;
        this.close = session.close;
    }
}

export async function startExpoWorker<Send = unknown, Receive = unknown, C = unknown>(
    configuration: C,
    source: LoadSource,
    options?: Omit<WorkerOptions<C>, "configuration">
) {
    const worker = new ExpoWorker<Send, Receive, C>(source, { ...options, configuration });
    await worker.ready;
    return {
        port: worker.port,
        /** @deprecated Use port. */
        endpoint: worker.port,
        closed: worker.closed,
        close: worker.close,
    };
}

async function createNativeWorker(source: LoadSource, signal: AbortSignal) {
    const native = moduleForHost();
    if (!native) throw new Error("The native Expo worker host is missing");
    const bundle = await source(signal);
    signal.throwIfAborted();
    if (typeof bundle !== "object" || !("inline" in bundle))
        throw new Error("Expected bundled worker source");
    const id = String(++nextWorker);
    const events = new NativeEventEmitter(native);
    const listener = events.addListener("partyStackWorkerEvent", (event) => {
        if (event.id !== id) return;
        if (event.kind === "error") return child.onerror?.({ message: event.payload });
        try {
            child.onmessage?.({ data: decodeFrame(event.payload) as Frame });
        } catch (error) {
            child.onmessageerror?.({ message: String(error) });
        }
    });
    const child: Child = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage: (frame) => native.post(id, encodeFrame(frame)),
        terminate() {
            listener.remove();
            native.stop(id);
        },
    };
    // Leave native startup under the session's timeout even if the bundle never attaches.
    try {
        native.start(id, bundle.inline);
    } catch (error) {
        listener.remove();
        throw error;
    }
    return child;
}

/** Resolve a Metro-root-relative worker entry in development and use the matching embedded module in releases. */
export function expoWorkerSource(
    entry: string,
    embedded: () => string
): (signal?: AbortSignal) => Promise<WorkerSource> {
    return async (signal) => {
        if (__DEV__) {
            const source = NativeModules.SourceCode;
            const scriptURL = source?.getConstants?.().scriptURL ?? source?.scriptURL;
            if (scriptURL && /^https?:/.test(scriptURL)) {
                const url = new URL(entry, scriptURL);
                url.search = `platform=${Platform.OS}&dev=true&hot=false&minify=false&resolver.partyStackWorker=1`;
                // Closing the worker before it starts cancels the download from Metro.
                const response = await fetch(url.href, { signal });
                if (!response.ok)
                    throw new Error(`Worker bundle failed with HTTP ${response.status}: ${url.pathname}`);
                return { inline: await response.text(), sourceUrl: url.href };
            }
        }
        return { inline: embedded(), sourceUrl: entry };
    };
}
