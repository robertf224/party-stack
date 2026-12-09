/**
 * The scenario's ontology server on a dedicated Hermes runtime, as Streamline mobile's worker
 * holds its replica: each ontology's owned backend (standing in for the remote source) behind a
 * replica route. The app's child views send it their live queries, one request per screen and
 * ontology, and receive only results.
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
const { workerRunner } =
    require("@party-stack/expo-runtime/worker") as typeof import("@party-stack/expo-runtime/worker");
const { serveOntologyWorker } =
    require("@party-stack/ontology-server/rpc/worker") as typeof import("@party-stack/ontology-server/rpc/worker");
const { trackerScenario } =
    require("@party-stack/ontology-ui-demo") as typeof import("@party-stack/ontology-ui-demo");
const { scenarioServer } =
    require("@party-stack/ontology-ui/scenario") as typeof import("@party-stack/ontology-ui/scenario");
const { MemoryRuntime, Runtimes } = require("@party-stack/runtime") as typeof import("@party-stack/runtime");
const { TraceRecording } =
    require("@party-stack/runtime/tracing") as typeof import("@party-stack/runtime/tracing");
const { Effect, Fiber } = require("effect") as typeof import("effect");
const { WorkerRunner } = require("effect/workers") as typeof import("effect/workers");

runExpoWorker<{ readonly seed?: number }>((configuration, port, signal, ready) =>
    Effect.runPromise(
        Effect.gen(function* () {
            const rpc = yield* serveOntologyWorker(scenarioServer(trackerScenario(configuration?.seed ?? 7)));
            ready();
            yield* Fiber.join(rpc);
        }).pipe(
            Effect.scoped,
            Effect.provideService(WorkerRunner.WorkerRunnerPlatform, workerRunner(port)),
            Effect.provideService(TraceRecording, "live"),
            Effect.provide(Runtimes.layer(MemoryRuntime.layer))
        ),
        { signal }
    )
);
