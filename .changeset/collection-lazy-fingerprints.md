---
"@party-stack/ontology": patch
"@party-stack/ontology-replica": patch
---

A collection no longer encodes every row it receives to detect changes.

To skip rewriting unchanged rows, the TanStack collection layer encoded each incoming row to a string twice (once to compare, once to remember) and kept the string. A first load has nothing to compare with, yet it encoded every row and held a second, encoded copy of the whole collection. A row is now fingerprinted only when a different object arrives for a key the collection already holds, and a row offered again as the same object is not read at all.

The replica also stops copying each incoming row of an object type that has no encrypted property.
