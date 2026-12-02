import { installChildPort } from "./child.js";

/** Install the requested Expo classes in this worker before importing Expo. */
export function installExpoWorkerModules(names: readonly string[]) {
    installChildPort();
    const { Platform, TurboModuleRegistry } = require("react-native") as typeof import("react-native");
    if (Platform.OS === "ios") TurboModuleRegistry.getEnforcing("PartyStackWorkerContext");
    const runtime = globalThis as typeof globalThis & {
        __installExpoWorkerModules?: (names: readonly string[]) => void;
    };
    if (!runtime.__installExpoWorkerModules) throw new Error("Missing Expo worker JSI installer.");
    runtime.__installExpoWorkerModules(names);
}
