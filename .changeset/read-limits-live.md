---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `maxOverfetchFactor` and `maxUnboundedRows` to live ontologies and replicated collections. A live query whose limit cannot be passed to the source, such as a locale sort or a computed filter, or that has no limit, loads at most its budget and answers itself from those rows, or fails with `NotImplemented` instead of loading every matching row. If more rows come to match later, its collection's health reports that error until they fit again. Remote reads default to a factor of 2 and a ceiling of 10,000 unless the direct adapter declares its own limits. On-device sources default to unlimited reads. A server applies its own settings when fetching candidates.
