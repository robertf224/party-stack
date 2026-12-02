import { createRequire } from "node:module";
import { expect, test } from "vite-plus/test";
import type plugin from "../plugin/index.cjs";
import type { ExportedConfig } from "expo/config-plugins.js";

const require = createRequire(import.meta.url);
const withWorker: typeof plugin = require("@party-stack/expo-worker/plugin");
const config = (): ExportedConfig => ({
    name: "Example",
    slug: "example",
    _internal: { projectRoot: process.cwd() },
});

test("filters only the configured Android worker modules before native startup", async () => {
    const location = "expo.modules.location.LocationModule";
    const result: ExportedConfig = withWorker(config(), {
        excludeAndroidModules: [location, location],
        androidReactPackages: ["example.SyncPackage"],
    });
    const mod = await result.mods!.android!.manifest!({
        ...result,
        modResults: {
            manifest: {
                $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
                queries: [],
                application: [{ $: { "android:name": ".MainApplication" } }],
            },
        },
        modRequest: {
            projectRoot: process.cwd(),
            platformProjectRoot: process.cwd(),
            platform: "android",
            modName: "manifest",
            introspect: true,
            ignoreExistingNativeFiles: true,
        },
        modRawConfig: result,
    });
    expect(mod.modResults.manifest.application?.[0]?.["meta-data"]).toContainEqual({
        $: { "android:name": "partyStackWorker.excludedExpoModules", "android:value": location },
    });
    expect(mod.modResults.manifest.application?.[0]?.["meta-data"]).toContainEqual({
        $: { "android:name": "partyStackWorker.reactPackages", "android:value": "example.SyncPackage" },
    });
    expect(result.mods?.android?.mainApplication).toBeUndefined();
    expect(() => withWorker(config(), { excludeAndroidModules: ["bad,class"] })).toThrow("fully qualified");
});
