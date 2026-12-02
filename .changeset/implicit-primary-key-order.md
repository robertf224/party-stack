---
"@party-stack/ontology": patch
"@party-stack/tanstack-db-patches": patch
---

A limited list no longer has to end its order with the primary key to load only its window.
TanStack DB already breaks ties by key in a query's results; the DB patch now does the same in
an exact window's comparator, and the collection appends the primary key, ascending, to the
order it sends the replica. In development, a limited list that still loads every matching row
says why, once per object type and reason.
