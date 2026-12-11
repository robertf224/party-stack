---
"@party-stack/ontology-replica": patch
---

A released subset whose first load has not finished is released at once instead of after the idle window. Its fetch is cancelled and its load slot goes to current reads, so a search replaced by the next keystroke no longer holds a slot for rows nobody wants. Subsets that have loaded, subsets a reader still waits for, a restarted replica's previous demand and a delivery subscription that closes keep the idle window as before.
