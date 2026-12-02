---
"@party-stack/ontology-replica": patch
---

When windows of one filter and order are due in the same sync pass, the widest loads first and the
narrower ones are answered by it, so a refresh makes one fetch instead of one per window.
