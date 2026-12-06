# Schema builder

Status: sketch for discussion. Nothing here is implemented, and it isn't planned for the
aggregations PR.

## Why

Types are written with `o`, the builders generated from the IR's own schema. Each union variant
becomes a function that takes the variant's value, so a type without parameters still needs an
empty object: `o.string({})`, `o.timestamp({})`, `o.optional({ type: o.string({}) })`. That is
exact and needs no upkeep, but it reads as IR rather than as a schema, and it is most noticeable
where types are written by hand: typed query inputs, ontologies defined in code, and tests.

Generating the builders from the schema was meant to make them automatic. A hand-written layer
for the common types is probably the better trade: the type grammar changes rarely, and the
cases that read well differ by type.

## Sketch

A `t` module, in the style of Zod: every type is a call, and arguments are only for parameters.

```ts
import { t } from "@party-stack/ontology-spec/schema";

query({ inputs: { projectId: t.string(), since: t.timestamp().optional(), tags: t.list(t.string()) } });

const Task = t.object("Task", {
    id: t.string().primaryKey(),
    title: t.string({ maxLength: 200 }),
    estimate: t.double().optional(),
    site: t.struct({ city: t.string(), zip: t.string().optional() }),
    project: t.link("Project"),
});
```

- **Calls for every type.** `t.string()` rather than a `t.string` constant, so every type reads
  the same, and a type that gains options (`t.string({ maxLength })`) keeps its spelling.
- **Modifiers as methods.** `.optional()`, `.primaryKey()` and similar read left to right, like
  Zod. The alternative is plain functions (`t.optional(t.string())`), which keep every value a
  plain IR node.
- **Same IR.** Each builder produces the `TypeDef` the IR uses today, with `const` inference, so
  `InferType` and query input types work unchanged. `o` stays as the exact, generated layer.

## Open questions

- Methods need a wrapper object around the IR node. Either every API that takes a type accepts
  the wrapper and unwraps it, or the wrapper is the IR node with non-enumerable methods, so it
  serializes as plain IR.
- Which modifiers are type-level (`optional`, `list`) and which belong to properties
  (`primaryKey`, display names, descriptions)? Properties may want their own builder
  (`t.property(t.string(), { displayName })`) rather than methods on types.
- Whether object types, links and actions defined in code use the same builder, or only property
  and input types do at first.
