# @party-stack/ontology-seed

Generate data for demo apps, benchmarks and regression tests using the same
definition the application uses. The generator has no storage or UI dependency.

## Try a large definition

```ts
import { describeOntology, seedOntology, syntheticOntology } from "@party-stack/ontology-seed";

const ir = syntheticOntology({ seed: 42, objectTypes: 1000 });
const data = seedOntology(ir, {
    version: 1,
    seed: 42,
    objects: {},
    defaultCount: 10,
    optionalProbability: 0.6,
    listLength: 2,
});

console.log(describeOntology(ir));
console.log(data.row("Type0", 9));
for (const name of data.objectTypes) {
    console.log(name, data.count(name));
}
```

`syntheticOntology` varies definition size independently of the amount of data.
Use `scale` for proportional growth or set `objectTypes`, `linkTypes`,
`actionTypes`, `functions` and `valueTypes` individually. The default workload
has 1,200 object types, some wide records, and a few frequently linked types.
Use your own definition to exercise your application's actual constraints and queries.

## Use an existing definition

`seedOntology` compiles a description against an existing Ontology. It generates
rows in memory without connecting to a provider or changing a store. You can
generate row 900,000 directly, split the same workload across workers or replay
one seed while changing an unrelated field. Keep the version, seed, description
and schema revision with a failing test. Pin the generator and dependency versions too.
Pass a literal definition from `defineOntology` for typed names, keys and rows.
In this example `ir` defines a project and its tasks.

```ts
import { seedOntology, type SeedDescription } from "@party-stack/ontology-seed";

const description = {
    version: 1,
    seed: 42,
    objects: {
        Project: { count: 1_000, properties: { owner: { kind: "name" } } },
        Task: {
            count: 100_000,
            properties: {
                title: { kind: "text", template: "Task {key}" },
                projectId: { kind: "reference", target: "Project", hot: { count: 10, probability: 0.8 } },
                rank: { kind: "integer", min: 0, max: 9 },
                status: { kind: "choice", values: ["new", "new", "closed"] },
                createdAt: { kind: "timestamp", startMs: 1735689600000, stepMs: 1000 },
            },
        },
    },
} satisfies SeedDescription;

const data = seedOntology(ir, description);
const task = data.row("Task", 41); // zero-based
const projectId = data.key("Project", 0);
const page = [...data.rows("Task", 500, 600)]; // end is exclusive
```

## Replay a query on an isolated backend

Install `@party-stack/ontology-seed`, `@party-stack/ontology-backend`,
`@party-stack/ontology-spec`, `@party-stack/runtime` and `effect` as development
dependencies. Save this as `replay.ts` in an ESM package and run it with
`node replay.ts` on Node 24 or newer. It creates a fresh in-memory store,
loads bounded batches and checks each result against the generated key.
The timer excludes setup, writes and assertions.

```ts
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { seedOntology, syntheticOntology } from "@party-stack/ontology-seed";
import * as q from "@party-stack/ontology-spec/query/ir";
import { MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";

const seed = 42;
const ir = syntheticOntology({ seed, objectTypes: 1200 });
const data = seedOntology(ir, { version: 1, seed, objects: { Type0: { count: 1000 } } });
const id = data.key("Type0", 41);
const document = {
    select: [
        q.sub("items", {
            from: { source: { objectType: "Type0" }, binding: "item" },
            where: q.eq(q.field("item", "id"), q.literal(id)),
            select: [q.selectField("id", q.field("item", "id"))],
        }),
    ],
};

const test = Effect.gen(function* () {
    const runtime = yield* (yield* Platform).acquire({ owner: "test", namespace: "demo" });
    const backend = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
    for (const type of data.objectTypes) {
        const count = data.count(type);
        for (let begin = 0; begin < count; begin += 500) {
            const end = Math.min(count, begin + 500);
            yield* backend.storage.transaction((tx) =>
                Effect.gen(function* () {
                    for (const row of data.rows(type, begin, end)) yield* tx.put(type, row);
                })
            );
        }
    }
    for (let i = 0; i < 6; i++) {
        const start = performance.now();
        const { data: actual } = yield* backend.execute(document);
        const elapsed = performance.now() - start;
        if (!q.equalValues(actual, { items: [{ id }] })) throw new Error("Point read failed");
        console.log({ seed, phase: i === 0 ? "first" : "repeat", ms: elapsed });
    }
});

await Effect.runPromise(test.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))));
```

To exercise an app, substitute its IR, recipe and query document. If using
the SDK builder, use `const compiled = compileQuery(yourQuery)` from
`@party-stack/ontology/query`. Pass `compiled.document` to the backend and
check `compiled.unwrap(actual)` against rows derived independently from the
fixture. See the [task board benchmark](../../apps/salesforce-task-manager/scripts/benchTasks.ts)
for a live window with a row moving into the top 50.

Vary one dimension at a time. Keep the query and rows fixed while growing
the catalog. Then hold the catalog fixed and grow the matching rows and
link fan-out. Record the first read separately, repeat with the same seed
on each version and include the device and storage driver with timings.
Direct fixture writes skip actions and authorization. To exercise those,
issue the edits through the same client and permissions as your app.

## How values are chosen

- Set `defaultCount` to include every type. Otherwise `objects` selects the
  types to generate. Integer keys start at 1. Unconstrained strings start
  at `TypeName-1`. Enum keys and fixed patterns like `^CASE-[A-Z]{2}\d{5}$`
  support direct indexing. Supply a distinct `keys` array in row order for
  other ID formats.
- Link fields and object references resolve to generated keys. For one-to-one
  links, each required value needs its own compatible target. Extra optional
  links are omitted. Narrow enums use direct lookups. A narrower regex can
  require enumerating and retaining matching target keys during setup.
- A hot draw chooses among the first N targets. Other draws see the full set.
  `choice` samples with replacement, so repeat a value to give it more weight.
  Names and fictional phone numbers can repeat. `text` expands `{index}` and
  `{key}`. For variable-width text use
  `{ kind: "paragraph", minLength: 40, maxLength: 8000 }` (UTF-16 code units).
- Explicit generators take precedence. Optional fields default to absent,
  except for references to populated targets. Set `optionalProbability` to
  control both. Lists default to empty. Maps populate enum keys. Named records,
  unions, successful results, dates, timestamps and geopoints have defaults.
  Enum constraints take priority over suggested strings. Complex patterns get
  bounded sampling. Provide explicit matching choices if sampling fails.
- An attachment is a handle. Image fields use an allowed media type.
  `{ kind: "attachment", mediaType: "image/png", poolSize: 8 }` shares IDs across
  rows. Omit the pool size for unique IDs. Supply bytes that match any file
  size or image constraints when testing upload or rendering.
- The generator validates each encoded row against the definition before
  returning it. It rejects impossible key counts, incompatible choices and
  unsupported required values such as ciphertext. Loading fixture storage
  directly skips action logic, authorization and cross-row business rules.
  Use isolated stores and exercise actions for those checks.

The exported `SeedDescription` Effect schema accepts data only. A tool or model
can propose a description without generating executable code. Apply your own
workload size limits before iterating a description from an untrusted source.

The repository includes these replay commands after building the packages.

- From the root, `node --expose-gc packages/ontology/bench/seedScale.ts 1000000 42`
  measures validated generation and setup across different definition sizes.
- From the root, `node packages/ontology/bench/ownedScale.ts 1 9 42 sqlite`
  measures full model open, inserts and point reads in the owned backend.
  Set the first argument to `0.1`, `1` or `3` for 120, 1,200 or 3,600 types.
- From the root, `node packages/ontology/bench/metadataInstall.ts --scale 1 --storage sqlite --reopen`
  measures opening a replica and reusing its catalog on disk.
- From the root, `node packages/ontology/bench/authorization.ts 100000 5 42 sqlite changes`
  checks grants and revocations against an independent ownership model.
- From the root, `node packages/ontology/bench/seededQueries.ts 1 5 42` reads a single
  row on a large synthetic definition with and without query parameters.
- From `apps/salesforce-task-manager`, `vpx scripts/benchTasks.ts 100000 42 5 memory`
  measures the board against a seeded owned backend. Use `sqlite` for a temporary
  database. The script checks both row order and subscription membership.
- Use `node packages/ontology/bench/authorization.ts 100000 5 42 sqlite query`
  to compare a policy-projected nested query against the same owner filter
  written directly, with an independent model checking both.
