import { NativeModules, Platform, TurboModuleRegistry } from "react-native";
import { openWorker } from "./session.js";
export type { WorkerPort } from "./channel.js";

export type WorkerSource =
    | string
    | { readonly inline: string; readonly sourceUrl?: string }
    | { readonly __rnworker: true; readonly id: string };

export function supportsExpoWorker() {
    return (
        (Platform.OS === "ios" || Platform.OS === "android") &&
        !!TurboModuleRegistry.get("ReactNativeWorkers")
    );
}

/** The source may be resolved asynchronously from an embedded or downloaded Expo asset. */
export function startExpoWorker<Send = unknown, Receive = unknown, C = unknown>(
    configuration: C,
    source: () => WorkerSource | Promise<WorkerSource>,
    options?: { name?: string; startupTimeoutMs?: number; shutdownTimeoutMs?: number }
) {
    return openWorker<Send, Receive, C>({
        ...options,
        configuration,
        async create() {
            const { Worker } =
                require("@ammarahmed/react-native-workers") as typeof import("@ammarahmed/react-native-workers");
            return new Worker(await source(), { nativeModules: true, name: options?.name });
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
                url.search = `platform=${Platform.OS}&dev=true&hot=false&minify=false&resolver.rnworkers=1`;
                const response = await fetch(url.href);
                if (!response.ok)
                    throw new Error(`Worker bundle failed with HTTP ${response.status}: ${url.pathname}`);
                return { inline: await response.text(), sourceUrl: url.href };
            }
        }
        return { inline: embedded(), sourceUrl: entry };
    };
}
