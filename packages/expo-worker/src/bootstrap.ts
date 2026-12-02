// Run before importing Expo or any library that evaluates native modules.
// Fast Refresh enumerates RN exports, including view-only lazy getters.
export function installExpoWorkerModules(names: readonly string[]) {
    const runtime = globalThis as typeof globalThis & {
        __ReactRefresh?: unknown;
        __r?: { Refresh?: unknown };
        __installExpoWorkerModules?: (names: readonly string[]) => void;
    };
    runtime.__ReactRefresh = undefined;
    if (runtime.__r) runtime.__r.Refresh = undefined;
    const { Platform, TurboModuleRegistry } = require("react-native") as typeof import("react-native");
    if (Platform.OS === "ios") {
        TurboModuleRegistry.getEnforcing("PartyStackWorkerContext");
        if (!runtime.__installExpoWorkerModules) throw new Error("Missing Expo worker JSI installer.");
        runtime.__installExpoWorkerModules(names);
    }
}
