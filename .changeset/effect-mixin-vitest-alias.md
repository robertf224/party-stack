---
"@party-stack/build-config": patch
---

`withEffect` no longer aliases `vitest` to `vite-plus/test`. Vitest already resolves `@effect/vitest`'s `vitest` import to the running instance; the alias resolved it from the importing package instead, so a package whose `vite-plus` was a different copy from the one running its tests loaded a second Vitest and found no suite.
