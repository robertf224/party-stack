# @party-stack/build-config

## 0.8.1

### Patch Changes

- 4860ee3: The library and app `test` tasks and the app `build` task no longer treat the workspace lockfile (`node_modules/.pnpm/lock.yaml`) as a cache input. Vite reads it to key its dependency cache, so Vite+ recorded it as an input, and any dependency change anywhere in a workspace reran every test. Vite+ still tracks each dependency file a task loads, so a dependency upgrade reruns only the tasks that load the upgraded package.

## 0.8.0

### Minor Changes

- 125cee3: The library preset's `check` task also checks the package's package.json, with the new `party-stack-package-check` command. A package with `exports`, `main` or `module` must declare `sideEffects`: `false` if importing its modules only defines exports, or a list of the files whose import runs code, such as CSS or a polyfill.

## 0.7.0

### Minor Changes

- e19b1ca: Library builds keep imports between a library's own modules as written, as `tsc` emits them, through a `keepRelativeImports` Rolldown plugin in the pack defaults. Rolldown no longer rewrites `export * as X` into an object assembled at runtime, which kept every export of X once any was used, so bundlers tree-shake namespace exports by member, as with Effect's modules (https://github.com/rolldown/rolldown/issues/7874). The plugin fails a build whose output imports a file it doesn't emit. Bundled and CommonJS libraries opt out with `pack: { plugins: [] }`. A library's output changes the next time it is built and released.

## 0.6.1

### Patch Changes

- 2a9f8d7: `withEffect` no longer aliases `vitest` to `vite-plus/test`. Vitest already resolves `@effect/vitest`'s `vitest` import to the running instance; the alias resolved it from the importing package instead, so a package whose `vite-plus` was a different copy from the one running its tests loaded a second Vitest and found no suite.

## 0.6.0

### Minor Changes

- 1785c28: effect-git's `CurrentBuildContext.layer` provides the build context from the run in GitHub Actions and from the checkout elsewhere, so programs no longer choose between `GitHubActions.layer` and `LocalBuildContext.layer` themselves.

    Scripts get their own TypeScript program in every package: `app/tsconfig.json` no longer includes `scripts/`, so an app with TypeScript scripts adds a `scripts/tsconfig.json` that extends `@party-stack/build-config/scripts/tsconfig.json`, as libraries already do. Scripts are Node programs run with `vpx`, apart from the app's browser and server code. Both presets find tests under `scripts/` as well as `src/`.

## 0.5.0

### Minor Changes

- 23e2987: Effect and React are now mixins on the two base presets instead of presets of their own. Each mixin lives under `mixins/`.

    - Effect: wrap a package's config in `withEffect` from `@party-stack/build-config/mixins/effect`, as in `defineLibraryConfig(withEffect({...}))` or `defineAppConfig(withEffect({...}))`, and list `@party-stack/build-config/mixins/effect/tsconfig.json` after the base in `extends`. `withEffect` passes a framework preset's own options through, so a TanStack Start app can use it too.
    - React: list `@party-stack/build-config/mixins/react/tsconfig.json` after the base in `extends`, as in `["@party-stack/build-config/tsconfig.json", "@party-stack/build-config/mixins/react/tsconfig.json"]`.
    - Removed: the `@party-stack/build-config/effect` export with `defineEffectLibraryConfig` and `defineEffectAppConfig`, and `effect/tsconfig.json`, `effect/app/tsconfig.json` and `react/tsconfig.json`.
    - `app/tsconfig.json` no longer includes React's JSX setting; React apps add the React mixin. The TanStack Start TSConfig already does.
    - App `check` tasks no longer rerun when only a package's directory listing changes, as for libraries.

## 0.4.0

### Minor Changes

- ef90f17: Add `defineEffectAppConfig` and `@party-stack/build-config/effect/app/tsconfig.json`: the app preset with Effect's lint rules, Vitest integration and language service, like `defineEffectLibraryConfig` for libraries.

## 0.3.0

### Minor Changes

- 93f9713: Type-check scripts, which run with `vpx` and are never built. The app preset now includes `scripts/**/*.ts`. Libraries add `scripts/tsconfig.json` extending the new `@party-stack/build-config/scripts/tsconfig.json`, which gives scripts their own program so library declarations keep `rootDir` at `src`. The base preset's `include` also covers `.tsx`, so the React preset no longer overrides it.

## 0.2.1

### Patch Changes

- a334126: Turn off declarations in the app TypeScript preset. Apps emit none, and TypeScript 7.1 otherwise reports declaration errors for app exports, such as a large generated ontology.
- dca26c6: Update `@effect/tsgo` to 0.76, which patches the `tsrs` type-aware linter that Vite+ 1.7 and later use in place of `oxlint-tsgolint`.

## 0.2.0

### Minor Changes

- 92480df: Add Effect-based transactional Tables with portable JavaScript/bigint/Temporal values,
  native SQL / user-space IndexedDB indexes, subset queries, and separate sparse-overlay composition.
  Provide IndexedDB, in-memory, and SQLite/PostgreSQL implementations with a shared conformance contract.
  Add an opt-in Effect library build/TypeScript preset and workspace development tooling.

    Port these experimental packages to ontology-storage, sql-ontology-storage, and
    indexeddb-ontology-storage. Add an ontology-derived object API with generated codecs,
    primary-key derivation, validated scalar paths, definition-drift guards, and native
    transactions. Keep the raw engine under explicit infrastructure exports. Document
    independent attachment-byte and replica-row retention without adding automatic GC.

    Allow storage models to derive codecs directly from ontology IR while retaining
    generated schemas for statically typed models.

### Patch Changes

- ca220d2: Replace the SQLite ontology attachment coordinator with shared transactional blob
  storage and a common owned backend composition. Remove the sqlite-ontology package.
  Rename durable-object-ontology to durable-object-ontology-storage and consolidate
  its R2 implementation on Alchemy's client, with separate storage bridges and an
  Alchemy constructor/resource example. Verify interrupted write/reader recovery with
  real local Durable Object resets.

    Stream attachment helper transfers over Effect RPC with scoped upload ownership,
    bounded acknowledged chunks, size/sequence validation and cancellation. Support
    source-only backend attachment/query helpers without constructing LiveOntology.
    Keep Effect test aliases from redirecting Vitest worker entry points.

## 0.1.3

### Patch Changes

- b11bae5: Require Vite+ 1.2 and preserve its built-in plugins when composing caller configuration, enabling automatic pnpm metadata normalization and Vitest cache tracking. Retain only generated-directory input exclusions for CI cache reuse.

## 0.1.2

### Patch Changes

- 4b553ad: Enable TypeScript path resolution by default in the shared app and library Vite configs. Preserve the default when merging caller resolve options, allow explicit opt-outs, and have the TanStack Start preset inherit the shared setting.

## 0.1.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.
