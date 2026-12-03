# Expo worker

`@party-stack/expo-worker` runs a headless Hermes worker on iOS and Android. The consuming app supplies the worker entry, Expo modules and message types.

## Starting and stopping a worker

- In the parent, import `ExpoWorker` from `@party-stack/expo-worker`. Construct a session with `new ExpoWorker(new URL("./task.worker.ts", import.meta.url), { name: "tasks", configuration })`. Subscribe through `worker.port`, await `worker.ready` before posting, and call `worker.close()` to release it. `worker.closed` signals exit. Each construction starts a dedicated worker, including when two calls use the same name. An app can share its session within one JS runtime.
- The optional `configuration` is app-defined startup data delivered to the child. An app with a fixed server URL can define it directly in its worker entry. The lower-level `startExpoWorker(configuration, source, options)` also accepts a source callback.
- In the worker entry, call `installExpoWorkerModules(names)` from `/bootstrap` before loading code that uses Expo modules. Register a handler with `runExpoWorker` from `/runner`. It receives the configuration, port, abort signal and `ready` callback. Call `ready()` after opening the resources needed to serve requests.
- Both ports carry JSON messages, `Uint8Array`s and `ArrayBuffer`s. They expose `postMessage` and `subscribe(onMessage, onError, accepts?)`. They buffer up to 64 messages or 1 MiB until a matching listener attaches. `close()` signals the handler to abort and waits for cleanup. Repeated calls share the same shutdown. The default startup and shutdown timeouts are 30 and 5 seconds, respectively.

## Expo and EAS integration

Add the package along with its native peer dependencies. Register `@party-stack/expo-worker/plugin` and rebuild the native client. Give the new binary its own Expo Updates runtime version when migrating an existing app. Set `excludeAndroidModules` to fully qualified classes that require an Activity, e.g. `["expo.modules.location.LocationModule"]`. This filters the headless registry before Expo initializes modules. The foreground registry retains those modules. Android automatically includes OP-SQLite when linked. Put any additional autolinked React package classes needed by the child in the plugin’s `androidReactPackages` array. Wrap the app's Metro config as shown below.

```js
const withExpoWorker = require("@party-stack/expo-worker/metro");
module.exports = withExpoWorker(config);
```

Add `"@party-stack/expo-worker/babel"` to the app's Babel plugins. The constructor accepts a literal relative file URL. The plugin and Metro adapter discover each worker entry from its call site.

Development clients fetch the worker from the current Metro origin. Release exports embed it in the platform's launch bundle, so EAS Update selects or rolls back the parent and worker together.

Applications that supply their own native host can use `openWorker({ configuration, create })` from `@party-stack/expo-worker/session` with the same child runner. The factory returns a worker with message and error handlers, `postMessage` and `terminate`. The session owns readiness, buffering and shutdown deadlines.

## Native responsibilities

Each start creates a bridgeless React Native host, a Hermes runtime, and a dedicated JS queue. React Native owns timers and native module invalidation. The worker port delivers messages to the active session. Closing the parent runtime releases its workers. On iOS, the worker binds its own Expo AppContext and callback scheduler. On Android it registers the selected Expo classes against the child ReactContext before running their initialization hooks. The Metro adapter packages the worker source with each platform’s launch bundle.

## SQLite bindings

When a worker uses OP-SQLite 18.2.5, register its runtime-scoped installation and callback fix before rebuilding the app.

```sh
pnpm dlx @party-stack/dependency-patches setup --group op-sqlite
```

The [patch CLI](../dependency-patches/README.md) also supports local tarballs and frozen installs.
