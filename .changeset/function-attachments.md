---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/foundry-ontology": minor
---

Pass a `File`, `Blob` or reusable attachment handle to a function, including nested parameters. Function inputs share action validation and multipart HTTP transport. Workers stream uploads with the call. Use the `functionParameter` target to stage a reusable file when the parameter has one attachment type. Regenerate ontology types to use the new input signatures. Function calls accept an optional abort signal.

Backends can consume byte sources in the optional third argument to `executeFunction`. Ordinary Foundry queries receive attachment IDs or media references. Register a `foundryVisionFunction` with `visionFunctions` to call an allowed Foundry vision model directly with image bytes and a prompt.
