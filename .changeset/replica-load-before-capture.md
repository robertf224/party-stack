---
"@party-stack/ontology-replica": patch
---

A child's new view starts loading the subsets it adds before the delivery captures the rows already cached for it. The load's first step, proving coverage in a small read, no longer waits behind that capture, so a search reaches its source sooner.

A load invalidated while it fetched still installs its rows before fetching again, but no longer writes coverage for them. That coverage was marked invalidated, yet a child reading its parent could still take it as cached rows confirmed earlier, and treat rows fetched before the change as its answer.
