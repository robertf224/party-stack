// Install native Expo modules before evaluating packages that read them at import time.
const { installExpoWorkerModules } = require("@party-stack/expo-worker/bootstrap");
installExpoWorkerModules([
    "AesCryptoModule",
    "AssetModule",
    "ExpoBlob",
    "BlobModule",
    "ConstantsModule",
    "CryptoModule",
    "ExpoFetchModule",
    "FileSystemModule",
    "FileSystemLegacyModule",
    "SecureStoreModule",
    "WebBrowserModule",
]);
globalThis.Event ??= require("react-native/src/private/webapis/dom/events/Event").default;
globalThis.EventTarget ??= require("react-native/src/private/webapis/dom/events/EventTarget").default;
globalThis.CustomEvent ??= require("react-native/src/private/webapis/dom/events/CustomEvent").default;
require("react-native/Libraries/Core/setUpXHR");
globalThis.TextDecoder ??= require("expo/src/winter/TextDecoder").TextDecoder;
const expoUrl = require("expo/src/winter/url");
globalThis.URL = expoUrl.URL;
globalThis.URLSearchParams = expoUrl.URLSearchParams;
globalThis.DOMException ??= require("expo/src/winter/DOMException").DOMException;
require("expo/src/winter/AbortSignal").installAbortSignalPatch(AbortSignal);
// Resolving Headers installs RN's Request and Response before switching to Expo fetch.
if (!globalThis.Headers) throw new Error("Expo worker fetch requires Headers");
globalThis.fetch = require("expo/fetch").fetch;
require("./lib/polyfill.js");
