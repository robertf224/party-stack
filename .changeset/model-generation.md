---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": patch
---

Model generation. A definition can list language models (`models`), and `LiveOntology.generate(request, { signal })` runs one request against one of them: text and image parts in, text or a value of an output type out. Typed output is decoded against its type keeping what it can: an invalid value under an `optional` is dropped and reported in `issues`, an invalid list element drops its whole list, and a request fails `ValidationFailed` only when the root is invalid. Images are attachment handles created with the `generateInput` target; a view over a server stages them there, so requests carry handles only. Aborting the signal cancels the call at its source.

Backends generate through the new optional `generate`, built with `makeGenerate` around a provider's handler (`makeOntologyBackend`'s `generateOutput`) or an owned backend's `models` handlers; a backend without one fails `NotImplemented`. Policies authorize models with `policy.models: [{ model, check }]`; a model without a rule is denied and hidden. Models are pulled by name only (`modelNames`), and a name the metadata doesn't have is left out. The meta ontology gains a `Model` object type, and `@party-stack/ontology-spec/models` exports the request types, the decoder and `toJsonSchema`.

Foundry finds a model by its `<model>.CreateChatCompletion` function in the Functions API, and generates through it, or through `<model>.CreateChatVisionCompletion` when a request has images.

Functions take the same option: `ontology.functions.name(parameters, { signal })`. Salesforce metadata answers model lookups with none.
