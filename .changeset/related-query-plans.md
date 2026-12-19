---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": patch
"@party-stack/ontology": minor
---

Observe projections and related rows on the replica. Observe grouped documents against a source with complete change notifications, or group local rows and pending edits with `{ consistency: "local" }`.

Adapters can declare inexact candidate scans, ordered continuation support and optional row estimates or indexes. The shared planner verifies matches before paging and uses previous probe counts to guide join order.

Use `exists` with `related` to filter rows through a link in either direction. Source queries, `ontology.liveQuery` subscriptions and offline pins share a planner that probes both sides and chooses which to read first. It checks links in batches, uses key lookups when possible and counts each matching row once across pages.

Pass `exists(rows, { flip: true })` to read the related rows first, or `flip: false` to read the outer rows first. Changing the hint changes the query document and pin identity. Automatic replanning preserves both.
