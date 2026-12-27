---
"@party-stack/duckdb-ontology": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-host": patch
"@party-stack/ontology-replica": patch
"@party-stack/ontology": patch
---

Use `makeDuckDbBackend({ ...options, action })` to bind individual writes, including
writes to mounted DuckLake tables. Relations remain read-only by default.

A backend query can signal native execution through an optional local
`canPushDown` hint. Hosts preserve native fragments through unrestricted,
same-schema bindings and compositions while retaining policy checks and read limits.

An optimistic submission without a local implementation now reports
`prediction: "none"` while awaiting the server.
