---
"@party-stack/foundry-ontology": minor
---

Send filters, groupings and measures on struct fields to Foundry, for fields of struct properties the IR declares. Reads now send missing-value checks, `like` word prefixes and, where Foundry compares the field exactly, `eq`, `in`, ranges, a `like` without wildcards and their negations, with Foundry's struct-field identifier, instead of loading a superset and filtering it locally. Aggregates group by, filter on and measure struct fields instead of refusing them.

Foundry compares a string struct field exactly only when it has the Selectable render hint: without it `eq` and `in` match no row and ranges compare word tokens, with no error. The adapter reads each object type's render hints from Foundry, keeping a successful answer and asking again after a failure, and keeps comparisons on a string struct field without the hint local, as before; an aggregate that needs one is refused. Numbers and timestamps compare exactly without the hint; booleans weren't checked, so they need it as strings do. Mark string struct fields you filter by Selectable to have those comparisons run in Foundry. Watches still keep struct-field filters local.
