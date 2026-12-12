---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-sql": patch
"@party-stack/foundry-ontology": patch
"@party-stack/salesforce-ontology": patch
"@party-stack/better-auth": patch
"@party-stack/ontology-devtools": patch
"@party-stack/dependency-patches": patch
---

A backslash in a LIKE or ILIKE pattern makes the character after it literal: `50\%%` matches values that start with "50%", and `a\_b` matches only "a_b". Before, `%` and `_` were always wildcards and a backslash was an ordinary character, so a search could not match those characters literally. `escapeLike(text)`, exported from `@party-stack/ontology-spec/query` and `@party-stack/ontology-storage`, turns typed text into a pattern that matches it as typed.

Every evaluator agrees: the reference evaluator, storage's matcher and index planner, the SQLite and PostgreSQL stores, the DuckDB compiler (`ESCAPE '\'`), and TanStack DB through the dependency patch. The Foundry adapter unescapes a pattern's literal start before sending it as an equality or a string range. Salesforce metadata search uses the shared matcher. Better Auth escapes the values in its `contains`, `starts_with`, `ends_with` and case-insensitive equality filters, so they no longer fall back to local filtering when a value holds `%` or `_`. Devtools no longer highlights escaped characters as wildcards.

A pattern that relied on a backslash being literal must now double it: `a\\b`.
