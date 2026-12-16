---
"@party-stack/foundry-ontology": minor
---

Add `requireBoundedWindows` to the Foundry backend constructors. Limited object reads fetch at most `offset + limit` rows or return an error that explains what to change. The adapter rejects unsupported sorts, approximate filters, inexact cursors and ordered windows over 10,000 rows. It accepts primary key and user ID lookups that fit the bound. Custom user integrations can report their bound through `maxRows`. Temporary failures looking up Selectable hints can be retried.
