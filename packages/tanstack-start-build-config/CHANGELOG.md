# @party-stack/tanstack-start-build-config

## 0.2.13

### Patch Changes

- Updated dependencies [b1a2bde]
    - @party-stack/vite-plugin-worktree-dev@0.3.0

## 0.2.12

### Patch Changes

- Updated dependencies [4860ee3]
    - @party-stack/build-config@0.8.1
    - @party-stack/vite-plugin-worktree-dev@0.2.1

## 0.2.11

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
- Updated dependencies [125cee3]
    - @party-stack/build-config@0.8.0
    - @party-stack/vite-plugin-worktree-dev@0.2.1

## 0.2.10

### Patch Changes

- Updated dependencies [e19b1ca]
    - @party-stack/build-config@0.7.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.9

### Patch Changes

- Updated dependencies [2a9f8d7]
    - @party-stack/build-config@0.6.1
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.8

### Patch Changes

- Updated dependencies [1785c28]
    - @party-stack/build-config@0.6.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.7

### Patch Changes

- 23e2987: Effect and React are now mixins on the two base presets instead of presets of their own. Each mixin lives under `mixins/`.

    - Effect: wrap a package's config in `withEffect` from `@party-stack/build-config/mixins/effect`, as in `defineLibraryConfig(withEffect({...}))` or `defineAppConfig(withEffect({...}))`, and list `@party-stack/build-config/mixins/effect/tsconfig.json` after the base in `extends`. `withEffect` passes a framework preset's own options through, so a TanStack Start app can use it too.
    - React: list `@party-stack/build-config/mixins/react/tsconfig.json` after the base in `extends`, as in `["@party-stack/build-config/tsconfig.json", "@party-stack/build-config/mixins/react/tsconfig.json"]`.
    - Removed: the `@party-stack/build-config/effect` export with `defineEffectLibraryConfig` and `defineEffectAppConfig`, and `effect/tsconfig.json`, `effect/app/tsconfig.json` and `react/tsconfig.json`.
    - `app/tsconfig.json` no longer includes React's JSX setting; React apps add the React mixin. The TanStack Start TSConfig already does.
    - App `check` tasks no longer rerun when only a package's directory listing changes, as for libraries.

- Updated dependencies [23e2987]
    - @party-stack/build-config@0.5.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.6

### Patch Changes

- Updated dependencies [ef90f17]
    - @party-stack/build-config@0.4.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.5

### Patch Changes

- Updated dependencies [93f9713]
    - @party-stack/build-config@0.3.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.4

### Patch Changes

- Updated dependencies [a334126]
- Updated dependencies [dca26c6]
    - @party-stack/build-config@0.2.1
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.3

### Patch Changes

- Updated dependencies [ca220d2]
- Updated dependencies [92480df]
    - @party-stack/build-config@0.2.0
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.2

### Patch Changes

- b11bae5: Require Vite+ 1.2 and preserve its built-in plugins when composing caller configuration, enabling automatic pnpm metadata normalization and Vitest cache tracking. Retain only generated-directory input exclusions for CI cache reuse.
- Updated dependencies [b11bae5]
    - @party-stack/build-config@0.1.3
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.1

### Patch Changes

- 4b553ad: Enable TypeScript path resolution by default in the shared app and library Vite configs. Preserve the default when merging caller resolve options, allow explicit opt-outs, and have the TanStack Start preset inherit the shared setting.
- Updated dependencies [4b553ad]
    - @party-stack/build-config@0.1.2
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.2.0

### Minor Changes

- cbdc5f7: Add a worktree dev Vite plugin with transitive Portless installation, package-derived
  hostnames, automatic branch or stable directory-hash prefixes for linked worktrees, an optional app name override, proxy startup, HMR, and route cleanup.
  Enable named local URLs by default in the TanStack Start build config.
  Preserve the configured Vite port for direct localhost access, falling back to an
  available port when occupied while registering the actual port with Portless.
  Print the named URL as `Worktree` and the direct localhost URL as `Local`.

    Link missing, gitignored `.env` and `.env.local` files independently from the matching app in the primary
    checkout before development env loading. Preserve existing files and symlinks,
    support disabling env linking, and leave builds, previews,
    tests, and task metadata discovery untouched.

    Expose the resolved development origin for app authentication and callback URLs.
    Use it as Issue Tracker's development auth base URL so worktree logins pass origin validation.

### Patch Changes

- Updated dependencies [cbdc5f7]
    - @party-stack/vite-plugin-worktree-dev@0.2.0

## 0.1.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/build-config@0.1.1
