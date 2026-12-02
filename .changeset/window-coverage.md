---
"@party-stack/ontology-replica": patch
---

Keep an ordered, limited subset correct when its source returns only that window. The replica
records where a loaded window ended and loads it again when a watched change, a read-back or
another load moves rows out of it, since the row that takes their place was never fetched;
before, it kept showing the moved row. A window is now loaded with a few rows of headroom
(`demand.windowHeadroom`, an eighth of its limit by default), so a row that leaves is replaced
at once and the reload waits until the headroom is used up. A window that loads reads back by
identity only the cached rows that would sort into it, instead of every cached row its filter
matches.
