---
"@party-stack/connect": minor
"@party-stack/foundry-object-set-watcher": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": patch
---

Give connection egress Effect views.

- `@party-stack/connect`: `ConnectionEgress` adds `http`, an Effect `HttpClient`, and `socket`, which opens an Effect `Socket`, both built on its `fetch` and `createWebSocket` by `makeConnectionEgress`. Code that builds an egress itself wraps its `fetch` and `createWebSocket` with `makeConnectionEgress`.
- `@party-stack/foundry-object-set-watcher`: the watcher's connection runs on an Effect `Socket`. The `socket` option opens it, such as from a connection egress; by default it comes from the client's `createWebSocket`.
- `@party-stack/foundry-ontology`: connection backends open the object-set watcher's socket through `egress.socket`.
- `@party-stack/salesforce-ontology`: the connection client uses `egress.http`.
