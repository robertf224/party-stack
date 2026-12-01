---
"@party-stack/ontology-replica": patch
---

Replicas of large Ontologies do less work per write and per definition read:

- Rebasing predictions after a base write (every install, delivery and confirmation) clears only the overlays that may hold predictions, instead of every object type's (three statements each: ~3.6k for ~1.2k object types). The first rebase after opening still clears them all.
- A dynamic definition is no longer read and compiled a second time on open: installing its metadata advanced the replica's revision while it was being read, which looked like a change.
