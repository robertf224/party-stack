---
"@party-stack/foundry-ontology": minor
"@party-stack/foundry-client": patch
---

Foundry actions are now applied with their request ID as Foundry's `idempotencyKey`, so a retried action is applied at most once, and the Foundry backend declares `supportsIdempotency`. A replica now retries an action whose outcome is unknown, such as one interrupted by a timeout, instead of blocking it until someone acknowledges it. When an earlier attempt already applied the action (`ApplyActionAlreadyCompleted`), the action commits and every modeled type is read back. When an earlier attempt is still running (`ApplyActionAlreadyStarted`), the action is retried. A request ID that isn't a UUID is sent as a UUID derived from it. The OSDK packages move to their latest versions, and the new Foundry parameter and function types (time series references, interface object sets, principals, vectors and others) are read into the meta ontology.
