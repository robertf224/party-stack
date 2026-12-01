---
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-storage": patch
---

SQLite storage keeps one native index per index name, shared by every table with an index of that name, instead of one per table. Every table lives in the same SQLite table, and SQLite evaluates each of its indexes on every write and statement prepare, so writes slowed with the number of tables: a replica of a large Ontology (~1.2k object types, so ~2.5k indexes) spent ~15 ms per row write and seconds per startup. Storage written by an older version is migrated once when it opens. SQLite unique indexes are now enforced by the write path, which probes them before inserting as it already did before updating. PostgreSQL is unchanged.
