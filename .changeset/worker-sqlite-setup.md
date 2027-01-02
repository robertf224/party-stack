---
"@party-stack/expo-worker": minor
---

The worker package now includes the runtime-scoped OP-SQLite 18.2.5 fix. Run `pnpm exec expo-worker setup` before rebuilding the app. Commit the copied patch file, workspace configuration and lockfile. Use `pnpm exec expo-worker check` to verify installation. Setup migrates the old shared config package's SQLite mapping without disturbing other patch entries.
