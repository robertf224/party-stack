---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": patch
"@party-stack/ontology": minor
---

Use `exists` with `related` to filter rows through a link, in either direction. Source queries, `ontology.observe` subscriptions and offline pins share a planner that chooses which side to read first, as a database flips a join: bounded probes of both sides find the selective one, a filter on a related primary key becomes a key lookup, and dense matches page through the rows in order while sparse ones narrow the search to referenced keys. Pass `exists(rows, { flip: true })` to read the related rows first, or `flip: false` to read the outer rows first. The hint never changes the result, and the query document and pin identity stay the same across plans.
