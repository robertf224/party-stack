---
"@party-stack/ontology-replica": patch
---

A demand served from stale coverage stops reporting that proof once the coverage passes `maxStaleAgeMs`.

When stale coverage expired, the replica invalidated the stored confirmation but left the proof recorded on the demands served through it. Normally the refresh that was due replaces it at once. While an action is being sent or awaits confirmation, though, installs are held back, so the refresh could not land and the demand went on reporting a stale proof past its bound, for as long as edits kept dispatching. An expired confirmation now clears those proofs, so the demand reads as unproven until a refresh installs.
