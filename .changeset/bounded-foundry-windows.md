---
"@party-stack/foundry-ontology": minor
---

Add `requireBoundedWindows` to the Foundry backend constructors. Opt in to reject limited object reads that would need more than `offset + limit` rows for local sorting or filtering.
