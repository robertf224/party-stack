---
"@party-stack/ontology-storage": patch
---

The platform SHA-256 digest is used for inputs up to 64 MiB (was 8 MiB). A large Ontology's
definition and contract signatures run to 10-20 MiB, and hashing one in portable JavaScript took
about 12 seconds on Hermes; the platform digest takes a fraction of a second.
