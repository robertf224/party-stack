# @party-stack/ontology-spec

## Author a typed definition

Use `schema` to build portable definitions. Each constructor carries its own value and
input types, so TypeScript can check a query without recursively inferring the entire IR.

```ts
import { cast, now } from "@party-stack/ontology/expression";
import { updateObject } from "@party-stack/ontology/program";
import { queryBuilder } from "@party-stack/ontology/query";
import * as s from "@party-stack/ontology/schema";
import type { ObjectOf, PrimaryKeyOf } from "@party-stack/ontology";

const status = s.oneOf(["open", "done"]);
const definition = s.ontology({
    id: "example.board",
    types: { Status: status },
    objectTypes: ({ reference }) => ({
        Task: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.integer(),
                status: reference("Status"),
                priority: { type: s.integer(), id: "rank" },
                updatedAt: s.timestamp(),
            },
        }),
    }),
    actionTypes: ({ objectReference }) => ({
        edit: s.actionType({
            parameters: {
                task: objectReference("Task"),
                text: s.string(),
                at: { type: s.timestamp(), defaultValue: now() },
            },
            program: ({ task, text, at }) => [
                updateObject(task, { priority: cast(text, "integer"), updatedAt: at }),
            ],
        }),
    }),
});
type App = typeof definition.Type;
type Status = typeof definition.Types.Status; // "open" | "done"
type Task = ObjectOf<App, "Task">;
type TaskId = PrimaryKeyOf<App, "Task">; // number
const query = queryBuilder<App>();
const tasks = query.from({ t: "Task" }).select(({ t }) => ({ id: t.id, status: t.status }));
```

Import individual constructors from `@party-stack/ontology/schema` or use a namespace.
The underlying spec package exports them from `@party-stack/ontology-spec/author`.
Use `id` for a stable public contract name. Two installations of `example.board` can
use different provider IDs, revisions, local aliases and data. An anonymous schema can
adopt an ID on upgrade. Once assigned, the ID survives patches and migrations. A
pull retains the contract ID even when it omits provider IDs. Avoid secrets in IDs.

`definition` is ordinary ontology IR. Both authored and generated definitions carry
type-only `Type` (the application model) and `Types` (named values). Each entry in
`App["objectTypes"]` pairs the primary key name with its properties. Declare relationships
in the top-level `linkTypes` array. The SDK groups the resulting link names by source type.

Declare reusable values in `types`. Object, action and function callbacks receive
a scoped `reference("Status")`. For nested declarations use `s.reference(baseTypes, "Status")`
and spread the same base declarations into the final map. Use
`s.namedType(s.string(), { nominal: true })` to distinguish validated values in TypeScript.
Brands survive code generation without adding a field to stored values.
Use `checkType(definition, "UserId", input)` from `@party-stack/ontology-spec/effect` to
validate an SDK input against that definition. It throws on invalid input and returns
the SDK representation, including nested results. Generated Effect codecs also return
branded values after validation. Identity is the pair of ontology ID and public name.
Provider IDs are omitted from portable snapshots by default. Renaming the type changes
its TypeScript identity. Assign a stable ontology ID when opting in. For separate
fragments use `s.reference(types, "UserId", "example.board")`. Scoped callbacks
supply the ID automatically. Always revalidate untrusted or older data.
Registration is explicit even for unused declarations and nested references. A bare type
is sufficient for a property or parameter. Add metadata with `{ type, displayName, id }`.
Only action parameters accept a `defaultValue`. A `functionSignature` declares the parameters
and return type that a module implements. An object reference carries the target object's primary key.
The action callback infers its type from the object declaration. Elsewhere, specify
`s.objectReference("Task", "integer")` for a numeric key or `s.objectReference("User", reference("UserId"))`
for a branded key. Schema assembly checks it.

Use `s.ontologyReference(schema)` for an instance of a known ontology. The schema needs
a stable ID, and the reference retains the schema's model for typed clients. Use
`s.ontologyReference()` when the target can vary by row. Both values carry a concrete
`{ ontology, id }` handle. A dynamic field can store a typed handle. A typed
field rejects a dynamic reference or a handle targeting another ontology.
The linker infers providers from typed properties and, for dynamic properties, from
concrete targets selected by `createOntology` or `instantiate` in action programs.

Use `s.egressReference("directory")` for a property that holds access to a bound
egress slot. In an action assignment, `deriveEgress("directory")` from
`@party-stack/ontology-spec/program` requests a fresh approval for that slot.
The deployment supplies the destination and permissions. The stored reference
carries an opaque `grant` that must match the owning property when opened.
Queries and parameter defaults cannot issue approvals.

Use `checks` for deterministic predicates. Each check can supply a public `message`
and a stable `code`. Value errors use the actual location in the input. Every check must pass. Use `or` within one
check for alternatives that share a diagnostic.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { gte, lt, matches } from "@party-stack/ontology-spec/expression";

const slot = s.integer({ checks: [{ test: (n) => gte(n, 0), message: "Choose a positive slot or zero." }] });
const book = s.actionType({
    parameters: {
        room: s.string({ checks: [{ test: (v) => matches(v, "^[A-Z][0-9]+$") }] }),
        from: slot,
        to: slot,
    },
    checks: [
        {
            test: ({ from, to }) => lt(from, to),
            code: "InvalidInterval",
            message: "Choose an end after the start.",
        },
    ],
});
```

`matches` searches for a literal RE2 pattern of up to 4096 characters. `oneOf`
accepts a nonempty array of strings or 32-bit integers. It emits membership
against a literal set. Both SDK generation and hand-authored models infer the
literal union. String suggestions carry labels and do not close the set.
To migrate raw string IR, replace the old enum constraint with `stringChoices(options)`
or replace a regex with `checks: [patternCheck(pattern)]`. Regenerate pulled schemas.
Attachment checks use the same `metadata(file)` expression as filters and projections.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { lte, metadata } from "@party-stack/ontology-spec/expression";

const photo = s.attachment({
    checks: [
        { test: (file) => lte(metadata(file).size, 5_000_000), message: "Choose a file up to 5 MB." },
        { test: (file) => lte(metadata(file).dimensions.width, 4096), message: "Check the image width." },
    ],
});
```

Queries can read `name`, `type`, `size`, `dimensions.width` and `dimensions.height`
from a visible attachment property. Each field is optional. A caller-supplied handle
alone gives no read access. The owned backend checks the metadata recorded for the
uploaded bytes before committing an action. In a replica, a local-only query can
use cached metadata even when it has no file bytes.

Programs compile to an atomic block of object edits. The callback supplies `createObject`
and `objectReference`. Import `updateObject`, `deleteObject` and `caseWhen` from
`@party-stack/ontology-spec/program` to choose a group of edits.

```ts
caseWhen(
    { when: remove, then: () => [deleteObject(task)] },
    { else: () => [updateObject(task, { done: true })] }
);
```

The first matching branch runs in the same transaction as the surrounding
edits. Omit `{ else }` to perform no edits when no condition matches.
The query entry point exports a separate `caseWhen` for choosing a value.
The [workflows library](../workflows/README.md) uses the same branch syntax
for sequences of operations across transactions.

Use `forEach({ item: items }, ({ item }) => [createObject("Item", { id: item.id })])`
to bind a list element inside a transaction. An error in any iteration rolls back all
edits. Use the expression `map` to compute a new list without writing objects.

An owned backend executes `program`. A replica uses an explicit `prediction` first,
then a registered local handler, then `program`. Set `prediction: false` to skip
optimistic edits. Policy projection publishes only visible edits as a prediction.
An updated prediction replays pending actions on open and preserves cached rows.
Low-level tools use `{ kind: "atomic", edits: [...] }` for both.

Use `policy` when a decision depends on the caller or other rows. Its callback
builds queries and expressions against the declared schema. The `bind` fields
come from the authority, even if the caller supplies another value.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { eq } from "@party-stack/ontology-spec/query";

const notes = s.ontology({
    user: s.string(),
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), owner: s.string() } }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string(), owner: s.string() },
            program: ({ id, owner }) => [createObject("Note", { id, owner })],
        }),
    }),
    policy: ({ query, user }) => ({
        objects: query
            .from({ n: "Note" })
            .where(({ n }) => eq(n.owner, user()))
            .select(({ n }) => ({ id: n.id, owner: n.owner })),
        actions: { add: () => ({ check: true, bind: { owner: user() } }) },
    }),
});
```

Generated union constructors are named after their union. Use `Type.list(Type.string())`,
`Type.reference("Status")`, `Type.objectReference("Task")` or `Expression.now()` from
`@party-stack/ontology/ir`. The same names work in type positions.
`cast` accepts `string`, `boolean`, `integer`, `float`, `double`, `date` and `timestamp`.
Dates use ISO text and timestamps require an offset or `Z`. An absent input propagates.
Invalid text or integer overflow fails evaluation, including during a migration.

The main entry exports ontology types, builders, structural validation, lenses,
`OntologyDefinition` and `OntologyObject`. Dates use `Temporal.PlainDate` and timestamps
use `Temporal.Instant`. The main entry has no dependency on a live runtime.

| Entry             | Contents                                                                       |
| ----------------- | ------------------------------------------------------------------------------ |
| `.`               | Typed authoring, IR constructors, module types, validation and lenses          |
| `/values`         | Type-only value primitives, including Temporal and attachment handles          |
| `/utils`          | Pure type/path/link/target helpers                                             |
| `/query`          | Structural query types and pure low-level construction helpers                 |
| `/json`           | Existing schema-aware JSON encoding and decoding                               |
| `/effect`         | Runtime schema compiler, Temporal schemas, and portable-to-Effect Result codec |
| `/effect/values`  | Type-only value view using Effect Result                                       |
| `/schema`         | The self-describing ontology IR definition                                     |
| `/constants`      | Generated constants for the IR                                                 |
| `/meta`           | The meta-ontology definition and its generated model types                     |
| `/meta/constants` | Generated meta-ontology constants                                              |
| `/examples/blog`  | Pure example ontology used by validation and live examples                     |
| `/generate`       | Build-time generators, formatting, and file generation                         |

The query grammar describes multi-root selections, correlated subqueries,
conditional fields, ordering and pagination. A `Query` extends the named `Subset`
definition's `where`, `orderBy` and `page` fields with `from` and `select`; there is
no nested `subset` wrapper. Both schemas reuse the same field definitions.
Expressions use top-level operator tags, including `case` and `exists`;
selections use `field`, `sub` and recursively branching `selectCase`. Flat joins
are deferred. Query execution, semantic validation and
authorization are still being implemented; these constructors alone do not enforce
permissions. The `/query` entry does not require Effect.

## Edit a definition

`applyOntologyPatch(ir, edits)` returns an independent draft. Use `create`, `update` and
`remove` on object types, actions, links, functions or named value types. Supply complete
changed rows to `update` and IDs to `remove`. A rename needs a stable ID. Omitting a
collection leaves it alone. Set a top-level descriptor such as `description` to `null`
to clear it. Unknown, duplicate and conflicting edits throw a `TypeError`. The helper
runs `validate` on the combined result so references can change in the same batch.

See [the field addition and release example](../ontology-backend/MODULES.md#edit-one-definition).
The [writable metadata backend](../ontology-backend/MODULES.md#administrative-metadata)
exposes the same edits as the `patchOntology` action with an `expectedVersion` guard.
Building and deploying a module are separate operations.

## Code generation and bootstrap

Codegen stays in this package for now. Generator imports are isolated under
`/generate`, although installing the package also installs its tooling dependencies.
The standalone `ontology-spec` CLI generates models without depending on the live
`ontology` package. The existing `ontology` CLI continues to support generation
and live metadata pulling.

```sh
pnpm --filter @party-stack/ontology-spec bootstrap
pnpm --filter @party-stack/ontology-spec generate:meta
```

The IR definition and checked-in generated builders/types bootstrap each other,
as before. Bootstrap is an explicit development command, not an automatic build
prerequisite or a dependency back into the live runtime. The meta generation
command emits types/constants with `--no-live`; its live factory stays in
`@party-stack/ontology`.

For an application or a storage-only model:

```sh
ontology-spec generate --ontology ./ontology.ts --outDir ./generated --namespace App --no-live
```

Omit `--no-live` to also emit a factory importing `@party-stack/ontology` in the
consumer's generated output. The generator itself does not import that runtime.
Generated model value types reference `@party-stack/ontology-spec/values`.
The legacy `ontology generate` command retains its existing value import path
for compatibility.

Programmatic `generateFiles` additionally accepts `emitLive`, `valuesImportPath`,
and `runtimeImportPath`. This supports bootstrap and runtime wrappers without
hard-coding a dependency from the spec package back to the runtime.

## Derived Effect schemas

For definitions loaded at runtime, build the same codec registries directly:

```ts
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";

const { objectSchemas, actionParameterSchemas } = compileEffectSchemas(ir);
```

This constructs Effect schemas without code generation or evaluating source text.
It captures the supplied definitions, supports recursive references, and throws
for invalid codec definitions during setup. It expects ontology IR, rather than
parsing an untrusted JSON document. Runtime-created registries have dynamic names
and value types; generated codecs additionally expose named static model types.
The runtime and generated codecs are tested against the same representative
values and the complete self-describing ontology, including JSON conversions.

Install Effect v4 when using this optional feature, then generate from the same IR:

```sh
ontology-spec generate --ontology ./ontology.ts --outDir ./generated --namespace App --no-live --effect
```

Both `ontology-spec generate` and the legacy `ontology generate` accept `--effect`.
The default output stays unchanged. The flag adds:

- `effect-types.ts`: the same models, with `result` represented by Effect's `Result.Result<A, E>`.
- `effect.ts`: named codecs such as `UserSchema`, plus `namedSchemas`, `objectSchemas`,
  `actionParameterSchemas`, `functionParameterSchemas`, and `functionReturnSchemas` registries.

`effect.ts` also re-exports the Effect model types, so consumers can import
`{ UserSchema, type User }` from one module or infer `typeof UserSchema.Type`.
The separate generated declarations provide type anchors for recursive schemas;
they are not a second authored model. The ontology definition and portable result
shape remain language-neutral, allowing future generators to map results to
another language's representation, such as Rust's `Result<T, E>`.

Each codec has the shape `Schema.Codec<EffectModel, CoreModel>`. Decoding converts
portable ontology values into the Effect view; encoding goes back to the core
view. Result values use Effect's constructors and helpers in memory, while their
portable shape stays `{ kind: "ok" | "err", value }`. Nested results compose the
same way. Models remain plain objects; no Schema classes or separate authored
schemas are required. Optional fields remain optional fields, not Effect Option.
Temporal remains Temporal in both in-memory views.

```ts
import { Result, Schema } from "effect";
import { JobSchema } from "./generated/effect.js";

// Assuming Job has a result field named outcome:
const job = Schema.decodeUnknownSync(JobSchema)({
    id: "job-1",
    outcome: { kind: "ok", value: "done" },
});
Result.match(job.outcome, { onSuccess: console.log, onFailure: console.error });
const portable = Schema.encodeSync(JobSchema)(job);

// Validate values that are already in the Effect view:
const validateJob = Schema.decodeUnknownEffect(Schema.toType(JobSchema));

// JSON codecs also encode Temporal as ISO strings and decode it back:
const json = Schema.toCodecJson(JobSchema);
const jsonText = Schema.fromJsonString(json);
const encodeJson = Schema.encodeEffect(jsonText);
const decodeJson = Schema.decodeUnknownEffect(jsonText);
```

The Effect-returning parser APIs retain `SchemaError` in the error channel;
`decodeUnknownSync` is useful for synchronous boundaries but throws on failure.
Use `Schema.toType(codec)` to validate existing Effect values, and `codec` itself
to decode the portable representation. `Schema.toCodecJson(codec)` composes the
portable conversion with canonical JSON encoding, including nested Temporal
values and nanosecond-precision timestamps. Temporal schemas use this package's
`temporal-polyfill` instances, matching existing ontology value types.

Generated codecs cover all current TypeDef kinds, including recursive named
models, tagged unions/results, string-key records, expression checks,
attachments, and object references. Integers validate as signed 32-bit numbers;
float/double values must be finite JS numbers (no float32 rounding is performed).
Attachment schemas validate handle shape and declared media types, not byte size,
image dimensions, or authorization. References validate the target primary-key
value, not target existence. Action defaults may be omitted but are evaluated by
the action runtime; optional action inputs retain their existing null semantics.
Context validation and operation execution are outside these generated codecs.

These are opt-in boundaries. Existing `/json` helpers keep their current behavior,
including their permissive decoding and optional-null normalization; they are not
replaced. New Effect codecs use Effect's normal parser options (for example,
unknown struct keys are stripped by default). `unknown` remains opaque in memory;
deriving a JSON codec does not promise arbitrary opaque values are serializable.
No bigint ontology kind is added: a future `long` type can define that explicitly.

When publishing generated models as a package, expose `./effect` by mapping that
export to `generated/effect.js` (and its declaration file). The supporting types
need no separate public package export.

Programmatic codegen exports `generateEffectSchemas`; `generateFiles` accepts
`emitEffectSchemas: true` to emit both additional files. Effect is an optional peer,
and ordinary spec entry points and codegen do not load the Effect runtime.

## Compatibility and next steps

`@party-stack/ontology`, `/utils`, `/values`, and `/json` retain their public spec
exports through this package. Existing live installations, backends, actions,
attachments, and generated live factories remain in `ontology`.

See the [module guide](../ontology-backend/MODULES.md) for the migration compiler,
compatible reads and local deployment. A lens is a record projection for which the
system can prove a reverse mapping. General expressions can still migrate values even
when a reverse read is unavailable.
