---
"@party-stack/dependency-patches": patch
---

Patch `@tanstack/db`'s `DbClient.collection` overloads so TypeScript 7.1 keeps the row type of descriptors without a schema instead of typing their rows as `never`.
