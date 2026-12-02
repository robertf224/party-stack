import type { ConfigPlugin } from "expo/config-plugins.js";

declare const plugin: ConfigPlugin<
    { excludeAndroidModules?: readonly string[]; androidReactPackages?: readonly string[] } | undefined
>;
export = plugin;
