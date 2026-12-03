import { decodeFrame, encodeFrame } from "./wire.js";
import type { TurboModule } from "react-native";

interface NativePort extends TurboModule {
    send(kind: string, payload: string): void;
    installModules(names: readonly string[]): boolean;
    onJSThread(): boolean;
}

const runtime = globalThis as typeof globalThis & {
    __ReactRefresh?: unknown;
    __r?: { Refresh?: unknown };
    __partyStackWorkerSend?: (kind: string, payload: string) => void;
    __partyStackWorkerReceive?: (payload: string) => void;
    __partyStackWorkerOnJSThread?: () => boolean;
    __installExpoWorkerModules?: (names: readonly string[]) => void;
};
let installed = false;

export function installChildPort() {
    if (installed) return;
    runtime.__ReactRefresh = undefined;
    if (runtime.__r) runtime.__r.Refresh = undefined;
    require("react-native/Libraries/Core/setUpGlobals");
    require("react-native/Libraries/Core/setUpTimers");
    require("react-native/Libraries/Core/setUpBatchedBridge");
    require("react-native/Libraries/Core/setUpPerformance");
    const { Platform, TurboModuleRegistry, DeviceEventEmitter } =
        require("react-native") as typeof import("react-native");
    let send = runtime.__partyStackWorkerSend;
    let receive: ((event: { data: unknown }) => void) | null = null;
    const deliver = (payload: string) => receive?.({ data: decodeFrame(payload) });
    if (Platform.OS === "android") {
        const port = TurboModuleRegistry.getEnforcing<NativePort>("PartyStackWorkerPort");
        send = (kind, frame) => port.send(kind, frame);
        DeviceEventEmitter.addListener("partyStackWorkerMessage", deliver);
        runtime.__installExpoWorkerModules = (names) => port.installModules(names);
        if (__DEV__) runtime.__partyStackWorkerOnJSThread = () => port.onJSThread();
    } else {
        runtime.__partyStackWorkerReceive = deliver;
    }
    if (!send) throw new Error("The worker bundle must run in a Party Stack worker host.");
    const emit = send;
    Object.defineProperty(runtime, "postMessage", {
        configurable: true,
        value: (frame: unknown) => emit("frame", encodeFrame(frame)),
    });
    Object.defineProperty(runtime, "onmessage", {
        configurable: true,
        get: () => receive,
        set: (listener: typeof receive) => {
            receive = listener;
            if (listener) emit("attached", "");
        },
    });
    installed = true;
}
