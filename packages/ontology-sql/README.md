# @party-stack/ontology-sql

Compiles party-stack storage queries (`Query`) and aggregate queries (`AggregateQuery`) to
parameterized SQL.

- `compileSubset(dialect, source, query, { columns, primaryKey })` selects one object type's rows,
  filtered, ordered as storage orders them, and windowed.
- `compileAggregate(dialect, source, query)` groups rows by keys and reduces each group by its
  measures.

A `SqlSource` names the relation (a table, a view, or a table function such as `read_parquet`)
and resolves each property path to SQL, so the same compiler serves native columns, JSON paths
and Parquet columns. A `SqlDialect` holds what differs between engines. Dialects live with the packages that run
them: `@party-stack/duckdb-ontology` has DuckDB's, whose time buckets match the reference
evaluator exactly.
