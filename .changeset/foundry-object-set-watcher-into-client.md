---
"@party-stack/foundry-client": minor
"@party-stack/foundry-ontology": patch
---

Move the Foundry object-set watcher into `@party-stack/foundry-client`, at `@party-stack/foundry-client/object-set-watcher` and `@party-stack/foundry-client/object-set-watcher/callback`. `@party-stack/foundry-object-set-watcher` is no longer published. `effect` is a peer dependency of foundry-client, used only by the watcher.
