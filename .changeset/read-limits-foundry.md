---
"@party-stack/foundry-ontology": minor
---

Hold every object and user read to a row budget, set with `maxOverfetchFactor` (default `Infinity`) and `maxUnboundedRows` (default 10,000) on `makeFoundryBackend` and `makeFoundryOntologyBackend`. A read without a limit, or one whose filter, sort or cursor Foundry cannot apply, requests at most one row past its budget to detect overflow and fails with `NotImplemented` if it needs more. A fallback after a rejected sort shares the original budget. Windows Foundry sorts and filters itself, and lookups by primary key, fetch their own rows however many. Reads of more than 10,000 rows, pins (downloads) included, now fail unless they ask for them with a limit or the backend raises `maxUnboundedRows`. Set both limits to `Infinity` to read as before.

Windows wider than one Foundry page are read by fresh searches after the last row, as are short pages, so a continuation that ignores the page size it asks for cannot fetch more than is left. A users integration's `loadSubset` receives the budget as `maxRows`. Admin can return a larger page than requested. The built-in integration stops at the first page over budget and reports the full count so the backend can reject the read.
