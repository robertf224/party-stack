---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `requireBoundedWindows` to live ontologies and replicated collections. A live query whose limit cannot be passed to the source, such as a locale sort or a computed filter, fails instead of loading every matching row. Set it for every object type or by name, and use `"all-reads"` to fail unlimited reads too. It defaults to the source's own setting, so views of a Foundry backend with `requireBoundedWindows: true` are strict. Nothing changes for other views.
