const { AndroidConfig, createRunOncePlugin, withAndroidManifest } = require("expo/config-plugins");
const { name, version } = require("../package.json");

function classNames(option, values) {
    if (
        !Array.isArray(values) ||
        !values.every((item) => typeof item === "string" && /^[\w$]+(?:\.[\w$]+)+$/.test(item))
    ) {
        throw new Error(option + " must contain fully qualified Android class names.");
    }
    return [...new Set(values)].join(",");
}

module.exports = createRunOncePlugin(
    (config, { excludeAndroidModules = [], androidReactPackages = [] } = {}) => {
        const settings = {
            "partyStackWorker.excludedExpoModules": classNames(
                "excludeAndroidModules",
                excludeAndroidModules
            ),
            "partyStackWorker.reactPackages": classNames("androidReactPackages", androidReactPackages),
        };
        return withAndroidManifest(config, (mod) => {
            const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
            for (const [key, value] of Object.entries(settings)) {
                if (value) AndroidConfig.Manifest.addMetaDataItemToMainApplication(app, key, value);
                else AndroidConfig.Manifest.removeMetaDataItemFromMainApplication(app, key);
            }
            return mod;
        });
    },
    name,
    version
);
