---
"@party-stack/foundry-ontology": patch
---

Reading query function types by name leaves out a name Foundry does not know (`QueryNotFound`)
instead of failing the whole read, as a lookup of a missing object or action type already did.
