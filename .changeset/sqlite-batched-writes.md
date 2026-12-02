---
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-storage": patch
---

SQLite writes a `putMany` batch in a few statements instead of two or more per row.

Each row of a batch took its own `INSERT`, and each unique index a `SELECT` per row to check its value was free. Installing ~3k loaded objects made ~9.5k statements (the rows, their retention records, and the primary-key probes); on a phone every statement is a native call that is prepared on its own, and they took most of the install.

Drivers may now implement `putMany` (several rows in one request) and `owners` (which rows hold any of a list of unique values). When a batch has distinct keys, claims each unique value once, and no other stored row owns one of them, the rows go in multi-row inserts and each unique index is checked with one query per 96 values. Any other batch is written row by row as before, so conflicts are reported exactly as they were. SQLite implements both (24 rows to an insert, under a hundred bound parameters a statement); PostgreSQL keeps per-row writes under its coordination locks. The same install now makes ~800 statements.
