/**
 * The scenario's server, its LiveOntology views and their live queries, on a dedicated Hermes
 * runtime. The app's JavaScript thread receives only query results.
 */
const { installExpoWorkerModules } =
    require("@party-stack/expo-worker/bootstrap") as typeof import("@party-stack/expo-worker/bootstrap");
// Install the native modules the scenario reads before importing anything that uses them.
installExpoWorkerModules(["AesCryptoModule", "CryptoModule"]);
// A worker runtime starts bare: install the web globals the scenario uses, as
// `@party-stack/expo-runtime`'s worker bootstrap does (except Expo fetch, which this demo doesn't use).
globalThis.Event ??= require("react-native/src/private/webapis/dom/events/Event").default;
globalThis.EventTarget ??= require("react-native/src/private/webapis/dom/events/EventTarget").default;
globalThis.CustomEvent ??= require("react-native/src/private/webapis/dom/events/CustomEvent").default;
// Installs AbortController and AbortSignal, among others.
require("react-native/Libraries/Core/setUpXHR");
globalThis.TextDecoder ??= require("expo/src/winter/TextDecoder").TextDecoder;
const expoUrl = require("expo/src/winter/url");
globalThis.URL = expoUrl.URL;
globalThis.URLSearchParams = expoUrl.URLSearchParams;
globalThis.DOMException ??= require("expo/src/winter/DOMException").DOMException;
require("expo/src/winter/AbortSignal").installAbortSignalPatch(AbortSignal);
require("./polyfills");

const { runExpoWorker } =
    require("@party-stack/expo-worker/runner") as typeof import("@party-stack/expo-worker/runner");
const { trackerScenario } =
    require("@party-stack/ontology-ui-demo") as typeof import("@party-stack/ontology-ui-demo");
const { openScenario } =
    require("@party-stack/ontology-ui/scenario") as typeof import("@party-stack/ontology-ui/scenario");
const { serveLiveOntologies } =
    require("@party-stack/ontology/remote") as typeof import("@party-stack/ontology/remote");

runExpoWorker<{ readonly seed?: number }>(async (configuration, port, signal, ready) => {
    const opening = openScenario(trackerScenario(configuration?.seed ?? 7));
    // Listen at once: requests wait for the views to open.
    const stop = serveLiveOntologies(
        opening.then((world) => world.ontologies),
        {
            postMessage: (message) => port.postMessage(message),
            subscribe: (onMessage) => port.subscribe(onMessage, () => {}),
        }
    );
    ready();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    stop();
    await (await opening).cleanup();
});
