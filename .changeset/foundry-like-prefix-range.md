---
"@party-stack/foundry-ontology": patch
---

A case-sensitive LIKE prefix (`like "Gol%"`) is sent to Foundry exactly, as a string range, instead of as a looser word prefix that the replica pages through and rechecks. A pattern that continues after its literal start is narrowed by that range. A search that ignores the case of its first letter can send `like "Gol%" or like "gol%"`: two exact ranges in one request. ILIKE is sent as a word prefix, as before.
