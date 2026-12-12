---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/foundry-ontology": minor
---

Functions take attachments. When a function runs, attachments in its parameters that the caller staged locally go with the call, as they do for actions: `executeFunction` takes `attachmentUploads`, a view over a server stages them there first so the call carries handles only, and remote handles are never downloaded. The `functionParameter` attachment target checks a file against the attachment type inside a function parameter. Owned function handlers read attachments with `attachments.blob`, and Foundry uploads them as attachments or media and passes their ids, as for actions. Function calls take a `signal`: `ontology.functions.name(parameters, { signal })`.
