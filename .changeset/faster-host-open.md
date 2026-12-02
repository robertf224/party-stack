---
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
"@party-stack/ontology-replica": patch
"@party-stack/ontology-spec": patch
---

Open a dynamic replica faster. Its first open reads only the Ontology descriptor's context to choose a storage partition (`pullContext`), instead of the whole selected definition, which the replica then read again through its metadata replica. Queries now read sibling subqueries at once instead of one after another, so a selection of several sources (such as a definition pull's object, link, action and value types) waits for the slowest read rather than for all of them in turn. `contextPartition` accepts anything with a `context`.
