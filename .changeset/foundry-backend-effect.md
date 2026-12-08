---
"@party-stack/foundry-ontology": patch
---

Foundry's backend prepares and submits actions, uploads attachments, reads attachment content and metadata, and runs functions as Effects that fail with typed `BackendError`s, rather than throwing them from Promise code to be caught and classified again. A missing attachment target is now `InvalidRequest`, and a media target outside an action is `NotImplemented`; both used to be reported as retryable `Unavailable`. A function's parameters that can't be encoded are `InvalidRequest`.
