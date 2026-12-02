# Expo worker

`@party-stack/expo-worker` runs a headless Hermes worker on iOS and Android. The consuming app supplies the worker entry, Expo modules and message types.

## Starting and stopping a worker

- In the parent, `supportsExpoWorker()` checks native availability. `await startExpoWorker(configuration, source, options)` resolves to `{ port, closed, close }` when the child signals readiness. The source callback returns the worker bundle. `closed` resolves on worker exit. Each call starts a dedicated worker, even when two calls use the same name. A host can cache the returned session for several callers in its own JS runtime.
- In the worker entry, call `installExpoWorkerModules(names)` from `/bootstrap` before loading code that uses Expo modules. Register a handler with `runExpoWorker` from `/runner`. It receives the configuration, port, abort signal and `ready` callback. Call `ready()` after opening the resources needed to serve requests.
- Both ports expose `postMessage` and `subscribe(onMessage, onError, accepts?)`. They buffer up to 64 messages or 1 MiB until a matching listener attaches. `close()` signals the handler to abort and waits for cleanup. Repeated calls share the same shutdown. The default startup and shutdown timeouts are 30 and 5 seconds, respectively.

## Expo and EAS integration

Add the package along with its native peer dependencies. Register `@party-stack/expo-worker/plugin` and rebuild the native client. Set `excludeAndroidModules` to fully qualified classes that require an Activity, e.g. `["expo.modules.location.LocationModule"]`. This filters the headless registry before Expo initializes modules. The foreground registry retains those modules. Wrap the app's Metro config as shown below.

```js
const withExpoWorker = require("@party-stack/expo-worker/metro");
module.exports = withExpoWorker(config, {
    root: __dirname,
    entry: "src/task.worker.ts",
    sourceModule: "app:worker-source",
});
```

Development clients fetch the worker from the current Metro origin. Release exports embed it in the platform's launch bundle, so EAS Update selects or rolls back the parent and worker together.

Applications that supply their own native host can use `openWorker({ configuration, create })` from `@party-stack/expo-worker/session` with the same child runner. The factory returns a worker with message and error handlers, `postMessage` and `terminate`. The session owns readiness, buffering and shutdown deadlines.

## Native responsibilities

On both platforms, `@ammarahmed/react-native-workers` creates the Hermes runtime and its JS thread, evaluates the bundle, transports messages and terminates the worker. On iOS, Party Stack’s TurboModule binds a separate Expo `AppContext` and selected module classes to the calling worker runtime. Its scheduler dispatches Expo callbacks through the worker’s call invoker. On Android the worker library creates the Expo registry and context itself. Party Stack’s plugin enables that integration and configures headless module exclusions.

## Native fixes

Register the matching fixes in the application workspace before prebuild. Install the OP-SQLite fix when the worker opens SQLite.

```sh
pnpm dlx @party-stack/dependency-patches setup --group expo-worker
pnpm dlx @party-stack/dependency-patches setup --group op-sqlite
```

The [patch CLI](../dependency-patches/README.md) also supports local tarballs and frozen installs.

- `@ammarahmed/react-native-workers@1.1.0-alpha.0`: on Android, release worker-owned JNI values while Hermes is alive and retain the Expo JSI context until Hermes finishes destroying its host objects. The patch also filters the Android worker's Expo modules using the plugin setting.
- `@op-engineering/op-sqlite@18.2.5` (for workers using OP-SQLite): install bindings against the calling Hermes runtime and its call invoker, keep runtime-specific JSI state separate, and release worker-owned resources at teardown.
