# @party-stack/expo-worker

## 0.1.2

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.

## 0.1.1

### Patch Changes

- e9a0909: Pass the worker's abort signal to its source loader. `expoWorkerSource` forwards it to the development bundle download from Metro, so closing a worker before it starts cancels the download.

## 0.1.0

### Minor Changes

- f72f140: Open existing Expo replicas using the Effect React Native SQLite adapter and OP-SQLite. Add a scoped Hermes worker with headless Expo module registration and Metro support for embedded bundles and Expo Updates.

    Start a dedicated worker with `new ExpoWorker(new URL("./issues.worker.ts", import.meta.url))`. Import `workerClient` and `serveOntologyWorker` from `@party-stack/expo-runtime/worker`.

    Serve ontology RPCs from a dedicated Expo replica worker and connect memory views through a scoped worker client. The integration acquires the durable owner before opening the server.

    Generalize the TanStack patch CLI as `@party-stack/dependency-patches`. The default group configures TanStack DB. The `op-sqlite` group configures runtime-scoped SQLite bindings. The Expo worker package provides its own iOS and Android hosts and Metro integration.

    Make the ontology collection persistence callback compatible with Expo SDK 57’s default Hermes Babel transform.
