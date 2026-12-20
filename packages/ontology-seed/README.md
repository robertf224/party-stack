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
- From the root, `node packages/ontology/bench/seededQueries.ts 1 5 42` reads a single
  row on a large synthetic definition with and without query parameters.
- From `apps/salesforce-task-manager`, `vpx scripts/benchTasks.ts 100000 42 5 memory`
  measures the board against a seeded owned backend. Use `sqlite` for a temporary
  database. The script checks both row order and subscription membership.
