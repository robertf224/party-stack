# Build config

Shared Vite+, Vitest, and TypeScript settings for libraries and apps.

```ts
import { defineLibraryConfig } from "@party-stack/build-config";

export default defineLibraryConfig();
```

```json
{
    "extends": "@party-stack/build-config/tsconfig.json"
}
```

There are two base presets, chosen by what a package produces: `defineLibraryConfig`
with `tsconfig.json`, and `defineAppConfig` with `app/tsconfig.json`. Features that
either kind may need are mixins on top of a base, never presets of their own. Each
mixin lives under `mixins/`:

| Feature                                         | Vite         | TSConfig                      |
| ----------------------------------------------- | ------------ | ----------------------------- |
| React and Expo (JSX, bundler module resolution) | none         | `mixins/react/tsconfig.json`  |
| Effect                                          | `withEffect` | `mixins/effect/tsconfig.json` |

A TSConfig mixin goes after its base in `extends`, which TypeScript applies in order:

```json
{
    "extends": [
        "@party-stack/build-config/tsconfig.json",
        "@party-stack/build-config/mixins/react/tsconfig.json"
    ]
}
```

A package's `scripts/`, app or library, gets its own TSConfig, since scripts are Node programs run
with `vpx` rather than part of the app or the library:

```json
// scripts/tsconfig.json
{ "extends": "@party-stack/build-config/scripts/tsconfig.json" }
```

Tests live beside their code, under `src/` or `scripts/`.

Only a framework preset that brings its own plugins and dependencies, such as
`@party-stack/tanstack-start-build-config`, combines a base and mixins under one name.

The preset provides:

- `check`, `build`, and `test` tasks, ordered after their prerequisites.
- A package.json check in `check`, through `party-stack-package-check`. A package that can be
  imported must declare `sideEffects`: `false` if importing its modules only defines exports, or a
  list of the files whose import runs code, such as `["*.css"]` or a polyfill. Without it, bundlers
  keep every module an app imports, used or not.
- Unbundled ESM, declarations, and source maps in `lib` through `vp pack`.
- Vitest discovery under `src`, with package-specific test options.
- TypeScript path resolution through `resolve.tsconfigPaths` for libraries and apps.
- Strict TypeScript settings targeting ES2022, with Node and DOM types.

Apps use `defineAppConfig` from the same package. It provides check/build/test/dev
tasks, browser targets, and `.test.ts`/`.test.tsx` discovery. Supply framework
plugins and app-specific settings in the caller. Apps extend
`@party-stack/build-config/app/tsconfig.json` for strict checks with bundler module
resolution and no emit; React apps add `mixins/react/tsconfig.json`.
TanStack Start apps use `@party-stack/tanstack-start-build-config` for framework
plugins, React Compiler, Tailwind, and the app TSConfig together.

Package options override the defaults. Resolve and individual task options are merged;
arrays and task cache options replace their defaults. Lint and formatting remain
in the workspace root.

The package builds during installation. After editing it, run
`vp run @party-stack/build-config#build`. If its `lib` output is missing, bootstrap
with `pnpm exec vp -C packages/build-config pack`.

## Effect

Effect packages mix Effect into either base preset; packages without Effect are unchanged:

```ts
import { defineLibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(withEffect());
```

```json
{
    "extends": [
        "@party-stack/build-config/tsconfig.json",
        "@party-stack/build-config/mixins/effect/tsconfig.json"
    ]
}
```

An app uses `defineAppConfig(withEffect({...}))` and puts `app/tsconfig.json` first.

This adds Effect's recommended type-aware lint rules and language-service plugin.
The root prepare hook patches workspace TypeScript 7 and Vite+'s bundled Oxlint via
`effect-tsgo patch --oxlint`. The lockfile pins the integration version. Ordinary
libraries do not opt in to the Effect rules or TypeScript plugin.

VS Code uses the workspace TypeScript SDK, and the recommended Effect extension
provides debugger utilities. Its extension does not itself install the language
service; that comes from the repository's `@effect/tsgo` dependency and patch step.
Diagnostics are disabled in the editor plugin to avoid duplicate reports from
Vite+/Oxc; editor hovers/refactors remain available. Reload the editor's TypeScript
server after the first installation. See [Effect's development guide](https://effect.website/docs/v4/getting-started/devtools).

### Effect tests and repository guidance

Official skills are installed under `.agents/skills`. Read the installed root
`node_modules/effect/AGENTS.md` completely before writing Effect code, following
its version-matched links for errors, services, schemas, resources, and tests.
Reusable Effect functions use `Effect.fnUntraced` unless a named tracing boundary
is useful. Infrastructure errors use `Schema.TaggedError`; application records
are not required to use Schema.

`withEffect` inlines `@effect/vitest`, so Vitest resolves its `vitest` import to
the running instance and Effect's test helpers register with Vite+'s runner
instead of a second Vitest. Install `@effect/vitest` in packages that use it. `it.effect`
provides Effect test services; use `it.live` for integration tests that need real
time or native I/O. The base presets do not add these defaults.
Caller inlined dependencies are merged with the Effect defaults.
