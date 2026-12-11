---
"@party-stack/ontology-replica": minor
---

Replica status says how committed state arrives and what an unfinished demand waits for. `sync` names the path (`loads`, `journal`, `selected-delivery`, `parent-delivery` or `parent`); `mode` still names only the upstream API family, so a child fed by an owned backend's selected delivery reports `mode: "adapter"` with `sync: "selected-delivery"`. A delivery-fed replica's `delivery` field gives the view generation it wants, the one it last sent upstream and when, how many subscriptions it has opened, and the last delivery it installed (sequence, kind and the object types it proved complete). Each demand behind its revision carries `waitingFor`: `load`, `delivery` or `parent`.
