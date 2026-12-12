---
"@party-stack/foundry-ontology": patch
---

A window ordered with missing values last, such as a title search with empty titles last, no longer asks Foundry separately for the rows missing that field when its filter cannot match them: a `like`, equality, `>` or `>=` on the field, or a `not` null check. A search with fewer results than its limit now takes one request instead of two.
