---
"@party-stack/ontology": minor
---

Add `@party-stack/ontology/remote`, which serves LiveOntology views from a worker. `serveLiveOntologies(views, port)` runs in the thread that holds the views; `connectLiveOntologies(port)` returns proxies with the same `liveQuery`, `actions` and `functions`. Live queries are evaluated in the serving thread and only their results cross, with unchanged rows keeping their identity. `messagePort` adapts a web `Worker` or `MessagePort`; any port with `postMessage` and `subscribe` works, such as an `@party-stack/expo-worker` port.
