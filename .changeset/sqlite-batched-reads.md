---
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-storage": patch
---

SQLite storage reads several rows with one statement (`getMany`, and the rows a batched write replaces) instead of one statement per row. Each statement is a native call on mobile; installing a large Ontology's metadata made tens of thousands of single-row reads, now a few hundred.
