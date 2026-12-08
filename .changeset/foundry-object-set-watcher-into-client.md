---
"@party-stack/foundry-client": minor
"@party-stack/foundry-ontology": patch
---

Move the Foundry object-set watcher into `@party-stack/foundry-client`, at `@party-stack/foundry-client/object-set-watcher` and `@party-stack/foundry-client/object-set-watcher/callback`. `@party-stack/foundry-object-set-watcher` is no longer published. The watcher's connection reads and writes its WebSocket through Effect's `Socket`, and a socket that opens after its watch was cancelled is still closed. `effect` is a peer dependency of foundry-client, used only by the watcher.
