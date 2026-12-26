# Salesforce Task Manager

Consumer example for the Salesforce ontology server and pull lifecycle.

## Generate the ontology

Configure an OAuth-enabled Salesforce External Client App as documented in
`packages/salesforce-client/README.md`, then:

```sh
cp .env.example .env
pnpm ontology:pull
pnpm ontology:generate
```

The pull command:

1. Opens a native Connect manager using the Node runtime.
2. Reuses a saved connection or starts the configured OAuth flow.
3. Opens the Salesforce metadata ontology.
4. Pulls `Task` and `User` metadata.
5. Emits `src/ontology/ontology.ts`.

## Verify the runtime

```sh
pnpm runtime:smoke
```

This opens the emitted ontology through the same Connect acquisition path, queries the
runtime `Task` collection, and prints the number of live Salesforce records
returned.

## Run the complete POC

```sh
pnpm demo
```

The TanStack Start app lives entirely in this package and opens Salesforce
through a SharedWorker running Connect and the data/metadata ontology routes.
Tabs use a memory runtime; the worker persists data in IndexedDB and attachment
bytes in OPFS. Sign-in uses OAuth PKCE in the tab. It reads
`Task` and `User` through the generated `OntologyReplica`; create, update, and
delete use the generated `createTask`, `updateTask`, and `deleteTask` actions.
The metadata panel searches the live meta ontology and batch-loads complete
action definitions through the Composite API.

## Benchmark the board offline

From the repository root run `vp run -t @party-stack/salesforce-task-manager#build`.
From this app directory run `vpx scripts/benchTasks.ts 100000 42 5 memory`.
Arguments are task count, seed, samples and storage (`memory` or `sqlite`).
SQLite uses a temporary directory, removed on exit. No Salesforce configuration
is required.

The workload uses the generated Task and User definitions and `recentTasks(50)`.
It moves old tasks into the visible window, checks the exact ordered result and
verifies subscription membership after each edit. The JSON separates fixture
loading, first query including index creation, warm queries, writes and delivery
after commit. Repeating the workload after a direct subset read detects accidental
dependencies on that path to prepare indexes. These are local backend timings.
They exclude React rendering, transport and provider latency.

## Replay board interactions offline

The [browser scenario](src/app/board.browser.test.ts) runs the real board in
Chromium with a local backend, using the benchmark's [task generator](scripts/taskSeed.ts).
Install Chromium with `vp exec playwright install chromium` from this app,
then run `vp run @party-stack/salesforce-task-manager#test` from the repository root.
The test checks how the newest 50 tasks are distributed across status columns,
edits a task while the window changes and verifies that the draft survives. Failures
include the seed, count and viewport width. See the [scenario report](../../specs/2026-12-20-ontology-simulation/README.md)
for the regression it found and the limits of browser replay.
