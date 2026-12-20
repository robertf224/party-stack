# Replaying ontology app scenarios

**Recommendation.** Share one description of the data and actions between a
fast simulation of the runtime and a small set of real browser tests. Use
the simulator to search many possible histories. Use the browser to decide
whether a person can still finish the task. Both need a way to identify a
wrong result even when two builds agree.

## What we tried

The [task manager test](../../apps/salesforce-task-manager/src/app/board.browser.test.ts)
mounts the actual board, its React hooks and a live replica in Chromium.
A [local session](../../apps/salesforce-task-manager/e2e/fixture.ts) supplies
a fresh in-memory owned backend. It uses the [same seed recipe](../../apps/salesforce-task-manager/scripts/taskSeed.ts)
as the 100,000-task benchmark. The browser test needs 51 tasks to exercise
a 50-row window. It uses no login, customer data or recorded credentials.

1. Compare each column's count and ordered cards to a fresh computation
   over the input rows, independent of the query planner.
2. Edit the newest card and type a draft. While the dialog is open, commit
   an update that moves the oldest task to the front.
3. Verify that the board replaces the right card, the draft survives, and
   canceling and reopening shows the saved value. Check Escape and page width.
   Repeat the same seed at desktop and phone widths.

**Bug found.** React Strict Mode ran the dialog effect, cleaned it up and
reopened the same element. The queued native close event arrived after it
had reopened, dismissing the editor. We observed the close event while
the element was still connected and open. Reducing the scenario to one task
(seed 7, 320 px) kept the failure. The component from `51b8ad68` failed
twice. The fix passed both replays. The [handler](../../apps/salesforce-task-manager/src/app/TaskManager.tsx)
now checks that the dialog is closed. This comparison varied the component
source and kept dependencies and test code fixed. It did not compare two
complete deployments.

Run `vp exec playwright install chromium` in `apps/salesforce-task-manager` once.
From the repository root run `vp run @party-stack/salesforce-task-manager#test`.
For data scale, follow the [offline benchmark](../../apps/salesforce-task-manager/README.md#benchmark-the-board-offline).
The browser exercise covers a local transaction and an unsaved draft.
Salesforce transport, persistence across process loss and submitted actions
need separate scenarios.

## What to borrow

- [Antithesis](https://antithesis.com/docs/resources/deterministic_simulation_testing/)
  controls nondeterminism and explores different executions. Its
  [assertions](https://antithesis.com/docs/product/writing_tests/assertions/)
  distinguish invariants from evidence that an interesting state was
  reached. Require that the grant was actually lost, the edit was pending
  or the window really overflowed. Otherwise a passing assertion can be empty.
- [Meticulous](https://app.meticulous.ai/docs/concepts/architecture-overview)
  replays selected sessions on both builds and compares key frames. We can
  generate useful variants before the first real session exists. Record
  business intents such as editing task 12 alongside user interactions.
  Reserve screenshots for layout and styling. Check behavior using ordered
  keys, visible values, focus, accessible controls and action outcomes.

## Smallest reusable design

A scenario should be plain data. A test driver chooses how to execute it.
The following is an example of the proposed format. Only
[`SeedDescription`](../../packages/ontology-seed/README.md) is a library API today.

```ts
const scenario = {
    version: 1,
    fixture: { recipe: "board-v1", seed: 42, count: 51 },
    actor: "editor",
    viewport: [375, 820],
    steps: [
        { edit: { type: "Task", index: 50 } },
        { fill: "Subject", value: "Unsaved draft" },
        { promote: { type: "Task", index: 0 } },
        { expect: "boardMatchesSnapshot" },
        { expect: "draftSurvives" },
    ],
};
```

- **Generate.** Vary row count around page boundaries, schema width and
  link fan-out independently. Add missing values, long text, repeated sort
  keys and skewed permissions. A model could propose a reviewed recipe.
  Keep inference outside replay. Create any state that needs action semantics
  through those actions. A valid row alone does not establish business validity.
- **Explore.** At the runtime boundary, use an Effect test clock, explicit
  message queues, deterministic IDs and fresh storage per run. Choose which
  ready message to deliver or when to advance time. Start with a pending
  edit, lost acknowledgement, reconnect and authorization change. Record
  each choice. Simulate process loss by reopening the same store. Run a
  smaller sample against SQLite and real workers to check the model.
- **Check.** Reuse the [snapshot oracle](../../packages/ontology-replica/src/queryOracle.ts)
  after each visible revision. Compare with the corresponding authorized
  snapshot including that actor's allowed pending edits. Assert eviction
  once revocation is delivered, never assume an offline device learned it
  immediately. Require progress within a bounded number of fair deliveries
  after connectivity returns. Track reads, bytes, evaluations and component
  commits separately from machine-dependent elapsed time.
- **Compare and reduce.** Run base and candidate from fresh stores and the
  same scenario. Repeat each to detect flakiness. Fail on violated invariants
  even if both versions agree. Review stable intentional differences. Delete
  unrelated steps and rows while retaining referenced IDs, required links
  and the failing predicate. Save the minimized recipe, schema and dependency
  versions, build IDs, schedule and first divergent checkpoint.

The current browser runner controls data and input order. Chromium, React
scheduling and native event dispatch still have their own timing.
[Playwright's clock](https://playwright.dev/docs/clock) can control page timers.
Wait on specific revision or UI conditions and keep
[accessibility snapshots](https://playwright.dev/docs/aria-snapshots) and
[visual comparisons](https://playwright.dev/docs/test-snapshots) separate.
Pin browser, OS, fonts, locale, timezone and viewport for image comparisons.

Start with an app-owned recipe and one replica test sharing the same trace.
Extract a test package when a second app exercises the same driver. Keep
Playwright and fault injection out of the generator's runtime dependencies.
