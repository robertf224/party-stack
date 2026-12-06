---
"@party-stack/build-config": patch
---

Turn off declarations in the app TypeScript preset. Apps emit none, and TypeScript 7.1 otherwise reports declaration errors for app exports, such as a large generated ontology.
