---
"@party-stack/better-auth": patch
"@party-stack/connect": patch
"@party-stack/db-fragments": patch
"@party-stack/design-system": patch
"@party-stack/duckdb-ontology": patch
"@party-stack/durable-object-ontology-storage": patch
"@party-stack/effect-git": patch
"@party-stack/effect-node-keyring": patch
"@party-stack/effect-oci": patch
"@party-stack/expo-worker": patch
"@party-stack/foundry-client": patch
"@party-stack/foundry-ontology": patch
"@party-stack/gitoxide": patch
"@party-stack/icons-blueprint": patch
"@party-stack/icons-expo": patch
"@party-stack/icons-lucide": patch
"@party-stack/icons-salesforce-lightning": patch
"@party-stack/icons": patch
"@party-stack/indexeddb-ontology-storage": patch
"@party-stack/node-runtime": patch
"@party-stack/ontology-backend": patch
"@party-stack/ontology-devtools": patch
"@party-stack/ontology-react": patch
"@party-stack/ontology-replica": patch
"@party-stack/ontology-server": patch
"@party-stack/ontology-spec": patch
"@party-stack/ontology-sql": patch
"@party-stack/ontology-storage": patch
"@party-stack/ontology": patch
"@party-stack/runtime": patch
"@party-stack/rust-build-config": patch
"@party-stack/salesforce-client": patch
"@party-stack/salesforce-ontology": patch
"@party-stack/sql-ontology-storage": patch
"@party-stack/tanstack-start-build-config": patch
"@party-stack/versioning": patch
"@party-stack/vite-plugin-worktree-dev": patch
"@party-stack/vite-plus-affected": patch
"@party-stack/vite-plus-remote-cache": patch
"@party-stack/web-runtime": patch
---

Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
