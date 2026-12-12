---
"@party-stack/ontology-server": patch
---

`OntologyClientOptions` now requires `ir` whenever `description` is set, as its documentation already said: a retained description names its definition by hash only, and a client given one without its definition fails at runtime. Passing a description alone is now a type error.
