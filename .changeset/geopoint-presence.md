---
"@party-stack/ontology-storage": patch
---

Index presence checks on top-level geopoints so SQL can apply an ordered page limit before returning rows. This avoids decoding the entire table to filter out missing coordinates.
