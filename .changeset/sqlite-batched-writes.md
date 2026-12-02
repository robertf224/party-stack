---
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-storage": patch
"@party-stack/expo-runtime": patch
"@party-stack/node-runtime": patch
---

SQLite writes a `putMany` batch in a few statements instead of two or more per row.

Each row of a batch took its own `INSERT`, and each unique index a `SELECT` per row to check its value was free. Installing ~3k loaded objects made ~9.5k statements (the rows, their retention records, and the primary-key probes); on a phone every statement is a native call that is prepared on its own, and they took most of the install.

Drivers may now implement `putMany` (several rows in one request) and `owners` (which rows hold any of a list of unique values). When a batch has distinct keys, claims each unique value once, and no other stored row owns one of them, the rows go in multi-row inserts and each unique index is checked with one query per batch. Any other batch is written row by row as before, so conflicts are reported exactly as they were. SQLite implements both; PostgreSQL keeps per-row writes under its coordination locks.

How much one statement carries is set by the new `maxParameters` option of the SQL tables (`make({ maxParameters })`). It defaults to 96 bound parameters (24 rows an insert), which every supported engine accepts. The Expo and Node runtimes set 900, so a replica's 128-row page is one insert: the same install makes about 500 statements, 48 of them inserts.
