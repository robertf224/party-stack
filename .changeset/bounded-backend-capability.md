---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-server": minor
---

Backends can declare `requireBoundedWindows`, and servers pass it on to their clients, so that live views know their source fails limited reads it cannot bound.

Fix a page after a cursor the source cannot apply, such as one on an emoji in Foundry. It could come back empty or short, and marked complete, because rows before the cursor were counted towards it.
