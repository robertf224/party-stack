---
"@party-stack/ontology-storage": patch
"@party-stack/ontology-replica": patch
"@party-stack/ontology": patch
---

The storage value codec reads and writes timestamps without Temporal's parser and formatter where it can prove the same result, and the path from a replica to a collection has spans where it had none.

- A stored row is decoded and encoded many times on its way through a replica, and a wide row holds dozens of timestamps. An instant written at second or exact millisecond precision is now parsed with the engine's own date code, checked against the exact text; an ISO calendar date is built from its digits; an instant in years 0000 to 9999 is formatted from its epoch value. Any other text, and every invalid one, still goes to Temporal. The stored format is unchanged, byte for byte.
- New spans: `Replica.observe.read` (a full read of an observed subset: the first batch, or a repair after a missed commit or a change under a window), and `Ontology.collection.compare` and `Ontology.collection.commit` under `Ontology.collection.publish` (choosing what changed, and the collection's own commit with its indexes and live queries).
