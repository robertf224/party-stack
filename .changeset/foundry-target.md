---
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-host": patch
"@party-stack/build-config": minor
---

Configure a named `foundryTarget({ baseUrl, ontologyRid, connection, pull, deploy })` in `targets` instead of constructing a pull backend. Put selection and transforms in `pull`. Omit `deploy` for read-only use. The optional experimental deployer packages trusted stateless JavaScript functions and binds approved fixed HTTPS sources. A streamed return type round-trips through Foundry metadata. Set `streamingFunctions` on the target to identify existing untagged generators.

Share the portable HTTP egress checks across owned deployments and Foundry function images. Build runtime bridges with `embedModule` from `@party-stack/build-config/mixins/embed`.
