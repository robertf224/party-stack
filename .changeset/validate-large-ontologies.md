---
"@party-stack/ontology-spec": patch
---

`validate` and `omitInvalid` take time proportional to the definition: they built an Ontology-sized context, and sets of every type name, for each action parameter and expression. Validating a large Ontology (~1.2k object types, ~1.9k action types) drops from ~630 ms to ~40 ms on Node, and metadata pulls validate their result on every read.
