---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
"@party-stack/ontology-server": patch
"@party-stack/foundry-ontology": patch
---

LOOKUP now accepts a MAP binding over a list of object references drawn from an input or context path, so `map(input, item -> lookup(item).property)` validates, executes in actions and queries, and keeps its property grants in definition projection. Foundry action rules that read a property of a list-of-objects parameter now convert to that mapping instead of failing the Ontology load.
