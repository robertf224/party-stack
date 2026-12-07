---
"@party-stack/durable-object-ontology-storage": minor
---

Move the Alchemy resource to Alchemy 2.0.0-beta.87, whose Cloudflare provider is `@alchemy.run/cloudflare`; import Cloudflare resources from there. The default encryption key's Secrets Store secret takes the logical id `<name>EncryptionSecret`, because Alchemy now requires unique ids across resource types. The key material keeps its id, so a deployment keeps its key, and the Worker reads the secret through the new binding name.
