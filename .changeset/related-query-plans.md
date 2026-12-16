---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": patch
"@party-stack/ontology": minor
---

Use `exists` with `related` to filter rows through a link. Source queries, `ontology.observe` subscriptions and offline pins share a planner that can check a selected parent, narrow the search to referenced keys, or check successive pages in order. The query document and pin identity stay the same across plans.
