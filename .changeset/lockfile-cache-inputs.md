---
"@party-stack/build-config": patch
---

The library and app `test` tasks and the app `build` task no longer treat the workspace lockfile (`node_modules/.pnpm/lock.yaml`) as a cache input. Vite reads it to key its dependency cache, so Vite+ recorded it as an input, and any dependency change anywhere in a workspace reran every test. Vite+ still tracks each dependency file a task loads, so a dependency upgrade reruns only the tasks that load the upgraded package.
