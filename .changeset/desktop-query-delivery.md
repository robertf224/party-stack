---
"@party-stack/duckdb-ontology": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-host": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/runtime": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-server": patch
"@party-stack/foundry-ontology": patch
"@party-stack/ontology-replica": patch
"@party-stack/ontology": patch
---

Use `makeDuckDbTables` with a dedicated DuckDB or DuckLake connection for an
owned store with native scalar scans and aggregates. For external relations,
`makeDuckDbBackend({ ...options, action })` can bind individual writes.

Use `Platform.withStorage` and `owned(module, { storage: isolated("analytics") })`
to place an owned module in a named store. Set `history.maxCommits` to zero to
create an instance with watches and receipts but no replay. Tables drivers
can satisfy an index natively or decline an advisory index with `indexStrategy`.

Use `compose({ id, imports })` to infer a disjoint public contract. Resolve
collisions explicitly with `alias(contract, { objectTypes: { User: "Agent" } })`.
The original provider contract still governs installation and authorization.

Backends expose the adapter planner’s existing `supports` decisions locally. Hosts preserve native fragments through unrestricted,
same-schema bindings and compositions while retaining policy checks and read limits.

Use `adapter(contract, open)` and `bundleDeployment` to pin adapter code in
the deployment graph. The adapter receives scoped `env`, `open` and `egress`
just like module handlers. Pass `loadJavaScript` directly to `makeHost`.
The in-process Node loader is for trusted releases only.

An optimistic submission without a local implementation now reports
`prediction: "none"` while awaiting the server.
