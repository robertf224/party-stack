---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `maxOverfetchFactor` and `maxUnboundedRows` to live ontologies and replicated collections. A live query whose limit cannot be passed to the source, such as a locale sort or a computed filter, or that has no limit, loads at most its budget and answers itself from those rows, or fails with `NotImplemented` instead of loading every matching row. If more rows come to match later, its collection's health reports that error until they fit again. The limits default to the source's own `readLimits`, over RPC too, so views of a Foundry backend load at most 10,000 rows a read unless told otherwise. Views of sources that declare none are unchanged.
