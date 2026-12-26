# Expo runtime

This runtime targets Expo SDK 57. Install `@party-stack/expo-runtime` and its Expo peer dependencies using SDK 57-compatible versions. Use Expo's installed native fetch; no separate `expo-fetch` package or fetch installer is needed. Persistent storage uses the Effect React Native SQLite adapter and OP-SQLite. The tested worker configuration uses Effect 4.1.4, `@effect/sql-sqlite-react-native@4.1.4`, and `@op-engineering/op-sqlite@18.2.5`. Install compatible peers and rebuild the app. Replicas reopen in the existing document directory under `SQLite/` with the same partition filenames. The runtime includes `expo-blob`.

The adapter imports OP-SQLite as a native peer. Install it directly in the Expo app so autolinking includes it in the binary. Choose a version allowed by the installed adapter and pin `18.2.5` for the worker patch. This repository builds and unit-tests against Effect and adapter `4.0.5` with OP-SQLite `17.1.2`. Adapter `4.0.5` requires OP-SQLite 17.x, while adapter `4.1.4` also accepts 18.x.

Import the required polyfill first in your application entry point, before importing application code or creating clients:

```ts
import "@party-stack/expo-runtime/polyfill";
import "expo-router/entry";
```

Use the lazy `expoPlatform()` layer from `@party-stack/expo-runtime` for native persistence:

```ts
import { expoPlatform } from "@party-stack/expo-runtime";

const runtime = expoPlatform(); // persistent SQLite, filesystem bytes, SecureStore keys
const uiRuntime = expoPlatform({ storage: "memory" });
```

`storage: "memory"` uses memory tables, attachment bytes, and ephemeral native encryption
keys. It retains Expo browser authentication and network connectivity without opening
SQLite, creating filesystem directories, or accessing SecureStore. This is useful for
`AuthenticationProvider` and a memory UI replica that needs Expo's platform capabilities.
Both modes acquire partitions lazily and release their NetInfo listeners with the scope.

### Serve a replica from a worker

`expoPlatform()` builds storage in the JS runtime that calls it. To move the durable replica off the UI thread, define a worker entry that imports `@party-stack/expo-runtime/worker/bootstrap` and calls `serveOntologyWorker({ owner, runtime, open })` from `@party-stack/expo-runtime/worker`. The runner acquires the SQLite writer lease before invoking the app’s server factory. Opening replica databases and deleting partitions are internal operations.

In the UI, pass `workerClient(() => new ExpoWorker(new URL("./issues.worker.ts", import.meta.url)))` and `expoPlatform({ storage: "memory" })` to the provider. For an app-owned session, pass `workerClient(session.port)` and close the session when its callers finish. The [Expo guide](../../apps/website/content/docs/expo.mdx#run-a-dedicated-worker) includes both entries, the server factory, the Android NetInfo configuration and the Metro setup.

### Serve a replica in the app runtime

For a durable parent plus a memory UI replica, build this layer in the application's Effect scope, provide its context while constructing the ontology server, then connect with `localClient(server)` from `@party-stack/ontology/local`. Use `expoPlatform({ storage: "memory" })` for React views that need Expo's native browser authentication without persistent UI storage. The [Expo guide](../../apps/website/content/docs/expo.mdx) shows Connect sign-in, saved Foundry accounts, ontology selection, object browsing, and background checkpoints through one shared device owner. Passing the default persistent runtime directly to `OntologyProvider` or `createOntologyReplica` instead creates one persistent UI replica.

The polyfill replaces global `Blob` with Expo Blob and global `File` with a compatible class extending Expo Blob. It also supplies secure native randomness when the host lacks it and leaves Expo’s installed fetch unchanged. Import it once at startup; it is a separate entry point so importing the runtime alone does not replace Blob or File. Attachment uploads use Expo’s default fetch; do not opt back into React Native fetch with `EXPO_PUBLIC_USE_RN_FETCH`.

Attachment storage requires blobs with `arrayBuffer()`, as provided by Expo Blob and Expo File. Blobs returned by other native libraries may still use React Native's older Blob implementation; convert those to compatible blobs before passing them to the runtime.

The persistent runtime streams cached attachments in 64 KiB chunks. Each playback opens its own read-only handle and closes it on completion, failure, or cancellation.

The file store's `localUri(key)` takes the storage key of one stored copy and returns its `file://` URI or `undefined` if the file is missing. It opens no stream and creates nothing on disk. A lookup does not keep the file alive. Storage can delete it when the attachment is released, evicted or replaced, or its partition is destroyed. Look up the URI for each use, treat the file as read-only, and handle a file that disappears before or during a read.

[#333](https://github.com/robertf224/party-stack/pull/333) adds this optional lookup to `BlobBytesService`. Applications use the higher-level `BlobStorageService.localUri(attachmentId)` from that change. It checks that the bytes are retained before resolving their storage key.

## Effect lifetime

`expoPlatform()` provides `Platform`, which lazily acquires each requested partition.
The lower-level `make()` requires `RuntimePartition` and `Scope`; `layer()` provides
one `Runtime` from that partition. Both accept the same optional `storage` setting; neither accepts owner/namespace arguments.
The view or [replica host](../ontology-host/README.md#work-offline-without-a-server) selects the partition and owns its scope. Completion, failure
or interruption closes persistent SQLite connections and removes NetInfo listeners. There is no runtime
Promise factory or manual runtime cleanup API; a Promise-based ontology view has
its own `cleanup()`.

## Platform secrets

The runtime uses SecureStore without an additional biometric authentication
requirement, so OAuth refresh can run without prompting. There is no global
`requireAuthentication` option. Interactive session unlock, per-use verification,
and separate policies for sensitive properties remain future work. Expo runtimes
supply an EncryptionKeyring backed by SecureStore and native expo-crypto AES-GCM for the downloaded-value row cache.

## Native configuration

Add the config plugin when using Expo prebuild/CNG:

```json
{
    "expo": {
        "plugins": ["@party-stack/expo-runtime/plugin"]
    }
}
```

The separate CommonJS entry runs in Expo's build process and does not load React
Native or the runtime. It configures SecureStore and foreground Location.
SecureStore supplies Android backup exclusions for entries whose device keys
cannot be restored.
No Face ID permission description is added, and an existing application-provided
description is preserved. WebBrowser's default plugin adds no configuration, so
it is not included; the experimental Android launcher activity stays disabled.
Your application still supplies its OAuth redirect scheme/URL.

The plugin also composes expo-location's plugin for foreground location only: it adds
the iOS "when in use" purpose string (keeping yours, or pass
`{ "locationPermission": "…" }`) and never requests background location. Pass
`{ "locationPermission": false }` for an app that never reads location.

## Device location

`Runtime.geolocation` (and `Platform.geolocation`) reads the device location through
expo-location. The native module loads and requests permission on first use. Failures are a
`GeolocationError` whose `reason` is `PermissionDenied`, `PositionUnavailable` or
`Timeout`; without a fresh fix it falls back to one at most five minutes old. Pass
`geolocation: false` to `expoPlatform` to leave it out. The web runtime provides the
same service over `navigator.geolocation`.

If you maintain custom Android backup rules, include equivalent SecureStore
exclusions yourself, then configure:

```json
["@party-stack/expo-runtime/plugin", { "configureAndroidBackup": false }]
```

The SDK preserves existing custom backup-rule references and warns when they need
manual integration. Avoid declaring the same SDK plugins separately with competing
options; Expo runs each plugin once. Changing plugins requires a native rebuild.
