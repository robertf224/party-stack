// Import native services lazily. Expo's worker bootstrap sets up network globals before use.
module.exports = {
    get Platform() {
        return require("react-native/Libraries/Utilities/Platform").default;
    },
    get NativeModules() {
        return require("react-native/Libraries/BatchedBridge/NativeModules").default;
    },
    get TurboModuleRegistry() {
        return require("react-native/Libraries/TurboModule/TurboModuleRegistry");
    },
    get NativeEventEmitter() {
        return require("react-native/Libraries/EventEmitter/NativeEventEmitter").default;
    },
    get DeviceEventEmitter() {
        return require("react-native/Libraries/EventEmitter/RCTDeviceEventEmitter").default;
    },
    get Systrace() {
        return require("react-native/Libraries/Performance/Systrace");
    },
    get AppState() {
        return require("react-native/Libraries/AppState/AppState").default;
    },
    get Linking() {
        return require("react-native/Libraries/Linking/Linking").default;
    },
};
