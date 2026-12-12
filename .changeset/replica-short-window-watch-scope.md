---
"@party-stack/ontology-replica": patch
---

A healthy watch on a short window (complete, with fewer rows than its limit) now maintains the window's whole filter, which the window already recorded as covered. Opening a watch for a wider window of the same filter, as a live query does when its first window comes back short, no longer invalidates that record and fetches again: the wider window is answered locally. A change the watch reports still invalidates it.
