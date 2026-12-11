---
"@party-stack/ontology": patch
---

A collection no longer keeps every row while any demand waits for its first batch. It keeps only the rows a pending demand's filter could return, so a replacement search still sees no flicker, and removes the rest. Rows that leave only because their demand was released are removed together in one sweep once publication has been quiet for 250 ms, or after at most 2 seconds, instead of in each release's own commit. A row its demand's data no longer includes still leaves at once.
