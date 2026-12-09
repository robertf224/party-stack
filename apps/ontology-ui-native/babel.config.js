module.exports = {
    presets: ["babel-preset-expo"],
    // Finds `new ExpoWorker(new URL("./entry.ts", import.meta.url))` and bundles the entry.
    plugins: ["@party-stack/expo-worker/babel"],
};
