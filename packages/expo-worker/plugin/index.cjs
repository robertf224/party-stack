const {
    AndroidConfig,
    createRunOncePlugin,
    withAndroidManifest,
    withPlugins,
} = require("expo/config-plugins");
const { name, version } = require("../package.json");

module.exports = createRunOncePlugin(
    (config, { excludeAndroidModules = [] } = {}) => {
        if (
            !Array.isArray(excludeAndroidModules) ||
            !excludeAndroidModules.every(
                (item) => typeof item === "string" && /^[\w$]+(?:\.[\w$]+)+$/.test(item)
            )
        ) {
            throw new Error("excludeAndroidModules must contain fully qualified Android module class names.");
        }
        config = withPlugins(config, [["@ammarahmed/react-native-workers", { androidNativeModules: true }]]);
        if (!excludeAndroidModules.length) return config;
        return withAndroidManifest(config, (mod) => {
            const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
            AndroidConfig.Manifest.addMetaDataItemToMainApplication(
                app,
                "reactNativeWorkers.excludedExpoModules",
                [...new Set(excludeAndroidModules)].join(",")
            );
            return mod;
        });
    },
    name,
    version
);
