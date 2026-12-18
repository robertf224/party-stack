# @party-stack/icons-lucide

## 0.3.0

### Minor Changes

- 4c8c912: Add navigation and triangle icons, recognize alternate Blueprint names for common map, people and activity icons, and preserve source names on round trips.

### Patch Changes

- Updated dependencies [4c8c912]
    - @party-stack/icons@0.3.0

## 0.2.3

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/icons@0.2.2

## 0.2.2

### Patch Changes

- c682216: Require lucide-react 1.69 or later. `@party-stack/icons-lucide` imports `lucide-react/dynamic`, which earlier lucide-react versions didn't list in an exports map, so Node's ES module resolver couldn't load it outside a bundler: in server-side rendering and tests, consumers had to bundle the package themselves. 0.2.1 allowed any lucide-react from 1.31.

## 0.2.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/icons@0.2.1

## 0.2.0

### Minor Changes

- 43dd60e: Add provider-neutral icon descriptors, canonical provider mappings and renderers, and ontology icon metadata conversion for Foundry and Salesforce.

### Patch Changes

- Updated dependencies [43dd60e]
    - @party-stack/icons@0.2.0
