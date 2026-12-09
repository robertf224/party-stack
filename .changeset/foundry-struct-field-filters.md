---
"@party-stack/foundry-ontology": minor
---

Send filters, groupings and measures on struct fields to Foundry. `eq`, `in`, ranges, missing-value checks, a `like` without wildcards and their negations on a struct field now go to Foundry's search with its struct-field identifier, instead of loading a superset and filtering it locally, and aggregates group by, filter on and measure struct fields instead of refusing them. Foundry matches `eq` and `in` on a string struct field only when the field has the Selectable render hint, and otherwise matches no row without an error, so mark every string struct field you compare for equality, including with a wildcard-free `like`, Selectable.
