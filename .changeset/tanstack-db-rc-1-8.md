---
"@party-stack/dependency-patches": minor
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
"@party-stack/ontology-devtools": minor
"@party-stack/db-fragments": minor
"@party-stack/better-auth": minor
---

Move to TanStack DB and React DB 1.0.0-rc.1.8. The peer dependencies now require that exact release, and `@party-stack/dependency-patches` ships its patches ported to it: run `dependency-patches setup` again after upgrading. The patches change nothing in behavior: exact ordered windows (`sync.supportsOrderedWindow`), `DbClient.collection` row types on TypeScript 7.1, synchronous Suspense readiness and initial-load retries. rc.1.6 through rc.1.8 fix ordered-window repairs that issued an extra request after their ordering changed, revalidate an ordered prefix when a retired request deletes one of its rows, and batch ordered cold loads. `@party-stack/db-fragments` adapts its list adapter to rc.1.8: DB now records an include wrapper's runtime when it constructs the wrapper, and its published build shortens the internal names of an include route's fields, which the adapter now reads by the route's shape. `@party-stack/ontology-devtools` finds a live query's source collections through DB's public `IR.collectCollectionSources`, because the published build renames the private method it used.
