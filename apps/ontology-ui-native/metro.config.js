const { getDefaultConfig } = require("expo/metro-config");
const withExpoWorker = require("@party-stack/expo-worker/metro");

module.exports = withExpoWorker(getDefaultConfig(__dirname));
