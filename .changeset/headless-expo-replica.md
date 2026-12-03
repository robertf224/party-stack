---
"@party-stack/expo-runtime": minor
"@party-stack/expo-worker": minor
"@party-stack/dependency-patches": minor
"@party-stack/ontology": patch
---

Open existing Expo replicas using the Effect React Native SQLite adapter and OP-SQLite. Add a scoped Hermes worker with headless Expo module registration and Metro support for embedded bundles and Expo Updates.

Start a dedicated worker with `new ExpoWorker(new URL("./issues.worker.ts", import.meta.url))`. Import `workerClient` and `serveOntologyWorker` from `@party-stack/expo-runtime/worker`.

Serve ontology RPCs from a dedicated Expo replica worker and connect memory views through a scoped worker client. The integration acquires the durable owner before opening the server.

Generalize the TanStack patch CLI as `@party-stack/dependency-patches`. The default group configures TanStack DB. The `op-sqlite` group configures runtime-scoped SQLite bindings. The Expo worker package provides its own iOS and Android hosts and Metro integration.

Make the ontology collection persistence callback compatible with Expo SDK 57’s default Hermes Babel transform.
