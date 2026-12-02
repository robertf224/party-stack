---
"@party-stack/foundry-ontology": patch
"@party-stack/ontology-storage": patch
---

Load an ordered, limited subset from Foundry as only its window, in one request. Since the
move to Effect-native replicas the adapter sent Foundry the filter alone, so a list of 100 rows
fetched every object its filter matched.

Foundry orders as storage does, checked against a live stack: strings by character code, case
sensitively; a missing value lowest (first ascending, last descending); timestamps as instants.
Rows that tie on every requested field come back in no particular order, so the adapter always
ends the order with the primary key, which Foundry honours. A query that places a leading
field's missing values the other way reads them as a second filtered segment, asked for only
when the first does not fill the window. A cursor becomes a range filter (`throughCursor`, new
in `@party-stack/ontology-storage`), so the next page is one request too.

A filter Foundry answers with a superset (a `like` prefix, sent as a word prefix) returns one
ordered page and says how far it read (`scannedThrough`); the backend fills the window from
there. A property Foundry cannot sort, an order by a boolean or a list, and a later order field
that places missing values where Foundry does not, load in full. A range comparison's guard against
`null` no longer makes its filter a superset.
