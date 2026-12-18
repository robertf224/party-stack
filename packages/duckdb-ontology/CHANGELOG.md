# @party-stack/duckdb-ontology

## 0.1.8

### Patch Changes

- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-spec@0.11.0
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/ontology-sql@0.1.7

## 0.1.7

### Patch Changes

- Updated dependencies [549dba5]
- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-spec@0.10.1
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/ontology-sql@0.1.6

## 0.1.6

### Patch Changes

- Updated dependencies [a61a310]
- Updated dependencies [9a54842]
- Updated dependencies [d92dccf]
- Updated dependencies [9a54842]
    - @party-stack/ontology-storage@0.6.0
    - @party-stack/ontology-spec@0.10.0
    - @party-stack/ontology-sql@0.1.5
    - @party-stack/ontology-backend@0.10.5

## 0.1.5

### Patch Changes

- Updated dependencies [47380d7]
    - @party-stack/ontology-backend@0.10.4

## 0.1.4

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-spec@0.9.1
    - @party-stack/ontology-sql@0.1.4
    - @party-stack/ontology-storage@0.5.4

## 0.1.3

### Patch Changes

- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-sql@0.1.3
    - @party-stack/ontology-storage@0.5.3

## 0.1.2

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-spec@0.8.1
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/ontology-sql@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
- Updated dependencies [c566a0f]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/ontology-spec@0.8.0
    - @party-stack/ontology-sql@0.1.1

## 0.1.0

### Minor Changes

- 404f0df: Grouped queries. A `Query` can group its rows by named keys (`groupBy`) and select aggregates: `count` (optionally distinct), `sum`, `avg`, `min`, `max` and `percentile`, each with its own `where` filter. `timeBucket` groups timestamps by fixed intervals or by calendar units in a time zone. Exact queries return plain rows; `accuracy: "approximate"` returns `{ rows, approximate, truncated }`.

    `LiveOntology.query(document, { inputs, signal })` runs a document once against the source without syncing rows. Backends can aggregate natively through the new optional `aggregateSubset`; provider backends that cannot fail a grouped query instead of reading every row. Foundry aggregates through its objects aggregate endpoint. The new `@party-stack/ontology-sql` compiles queries and aggregates to SQL, and `@party-stack/duckdb-ontology` is a read-only backend over DuckDB relations.

### Patch Changes

- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/ontology-sql@0.1.0
