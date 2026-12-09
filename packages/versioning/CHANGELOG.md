# @party-stack/versioning

## 0.2.4

### Patch Changes

- Updated dependencies [03bce83]
    - @party-stack/effect-git@0.4.0

## 0.2.3

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/effect-git@0.3.1

## 0.2.2

### Patch Changes

- Updated dependencies [1785c28]
    - @party-stack/effect-git@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [e875e13]
    - @party-stack/effect-git@0.2.0

## 0.2.0

### Minor Changes

- 973aee5: Return Effect's `SemVer` instead of a `Version` class. Format it with `SemVer.format`, not `String(version)`, which now gives `SemVer(…)`. Use `SemVer.isPrerelease` for previews and `SemVer.Order` to sort.

### Patch Changes

- Updated dependencies [973aee5]
    - @party-stack/effect-git@0.1.1
