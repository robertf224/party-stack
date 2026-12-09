---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": patch
---

Models as functions. A function can take its return type from a parameter (`returnTypeArgument`), like a generic's type argument: the caller passes a type, and the call returns `{ value, issues }`, with the result decoded against that type keeping what it can. An invalid value under an `optional` is dropped and reported, an invalid list element drops its whole list, and a call fails `ValidationFailed` only when the root is invalid. Generated types carry the argument, so a type written inline types the value.

Function calls send staged attachments along, as actions do: `executeFunction` takes `attachmentUploads`, a view over a server stages them there first, and the `functionParameter` attachment target checks a file against a function parameter's attachment type. Owned handlers read them with `attachments.blob`. Function calls take a `signal`.

A function with `contract: "model"` is a language model call: instructions, messages of text and image parts, an output type and a token limit (`modelFunction` builds one). Model calls are checked against the contract before they run, owned model handlers run outside the read transaction, and policies authorize them with ordinary function rules. Models are pulled by name (`modelNames`), with a name the metadata doesn't have left out, through a new `Model` meta object type whose rows are function definitions.

Foundry finds a model by its `<model>.CreateChatCompletion` function in the Functions API and calls it, or `<model>.CreateChatVisionCompletion` when a message has an image. Salesforce metadata answers model lookups with none.
