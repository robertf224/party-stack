---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/ontology-devtools": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": minor
"@party-stack/sql-ontology-storage": minor
"@party-stack/durable-object-ontology-storage": minor
"@party-stack/ontology-react": patch
"@party-stack/better-auth": patch
"@party-stack/connect": patch
"@party-stack/expo-runtime": patch
"@party-stack/web-runtime": patch
---

Rename query functions to functions, so they no longer read as part of the query language.

- The IR's `queryFunctionTypes` is now `functions`, and `QueryFunctionTypeDef` is `FunctionDef`. Regenerate generated ontology files.
- `LiveOntology.queryFunctions` is now `LiveOntology.functions`.
- The backend method `queryFunction` is now `executeFunction`, and the `QueryFunction` RPC is `ExecuteFunction`.
- Policy rules for functions are `policy.functions`, and each names its function as `function` (was `queryFunctionType`). Encrypted-value targets name it the same way.
- Generated ontology types list functions under `functions`, and helpers follow (`FunctionName`, `FunctionByName`).
- The meta ontology's `QueryFunctionType` object type is now `Function` (`meta.objects.Function`). Its generated type is `Function`, exported from `@party-stack/ontology` as `MetaFunction`.

Replicas keep their cached rows: the definition contract changes once, and the reset plan clears no object type. A meta replica refetches function definitions.
