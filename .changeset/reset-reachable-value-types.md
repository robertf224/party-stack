---
"@party-stack/ontology-replica": patch
---

A definition change resets only object types whose own contract changed, counting just the
named value types each type reaches. Before, any difference in a definition's named value types
reset every type, so a definition that gained or lost an object type (and the value types only
it used) cleared all cached rows. The shared contract (context and policy) likewise counts only
the value types the context reaches.
