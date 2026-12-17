---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": patch
"@party-stack/ontology": minor
---

Use `exists` with `related` to filter rows through a link in either direction. Source queries, `ontology.observe` subscriptions and offline pins share a planner that probes both sides and chooses which to read first. It checks links in batches, uses key lookups when possible and counts each matching row once across pages.

Pass `exists(rows, { flip: true })` to read the related rows first, or `flip: false` to read the outer rows first. Changing the hint changes the query document and pin identity. Automatic replanning preserves both.
