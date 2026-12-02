import {
    NativeEventEmitter,
    NativeModules,
    Platform,
    TurboModuleRegistry,
    type TurboModule,
} from "react-native";
import { openWorker, type WorkerStartup } from "./session.js";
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

export function startExpoWorker<Send = unknown, Receive = unknown, C = unknown>(
    configuration: C,
    source: () => WorkerSource | Promise<WorkerSource>,
    options?: { name?: string; startupTimeoutMs?: number; shutdownTimeoutMs?: number }
) {
    return openWorker<Send, Receive, C>({
        ...options,
        configuration,
        async create() {
            const native = moduleForHost();
            if (!native) throw new Error("The native Expo worker host is missing");
            const bundle = await source();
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
        },
    });
}

/** Resolve a Metro-root-relative worker entry in development and use the matching embedded module in releases. */
export function expoWorkerSource(entry: string, embedded: () => string): () => Promise<WorkerSource> {
    return async () => {
        if (__DEV__) {
            const source = NativeModules.SourceCode;
            const scriptURL = source?.getConstants?.().scriptURL ?? source?.scriptURL;
            if (scriptURL && /^https?:/.test(scriptURL)) {
                const url = new URL(entry, scriptURL);
                url.search = `platform=${Platform.OS}&dev=true&hot=false&minify=false&resolver.partyStackWorker=1`;
                const response = await fetch(url.href);
                if (!response.ok)
                    throw new Error(`Worker bundle failed with HTTP ${response.status}: ${url.pathname}`);
                return { inline: await response.text(), sourceUrl: url.href };
            }
        }
        return { inline: embedded(), sourceUrl: entry };
    };
}
