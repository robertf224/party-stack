# @party-stack/workflows

Use the library to implement an action with a durable program. The application declares the action parameters and decides who may submit it. The library adds its own private progress log. Its only public field in the start receipt is a string called `runId`.

```ts
import { implementOntology, provide, schema as s } from "@party-stack/ontology-spec";
import { workflows, workflowRun } from "@party-stack/workflows";

const jobs = provide(workflows);
const ontology = s.ontology({
    id: "follow-ups",
    user: s.string(),
    objectTypes: {
        Reminder: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
    actionTypes: ({ createObject }) => ({
        schedule: s.actionType({ parameters: { id: s.string() }, returnType: workflowRun() }),
        remind: s.actionType({
            parameters: { id: s.string() },
            program: (p) => [createObject("Reminder", p)],
        }),
    }),
});

const app = implementOntology(ontology, {
    actionTypes: {
        schedule: jobs.workflow(({ parameters, sleep, applyAction }) => {
            sleep(60_000);
            applyAction("remind", parameters);
        }),
    },
});
const activity = jobs.activity(app);
```

## What ships in a release

Package `app` with the ordinary module builder. The workflow callback runs at build time. For the example above, the compiler produces two private actions. The start expression subscribes to a one-minute delay with `id` as an input. The delay's receipt selects the second action, which submits `remind({ id })`. Its receipt finishes the run. The start receipt is available immediately after acceptance.

The workflows package owns the control flow, the `WorkflowRun` schema, the actions that record progress, and the activity query. The host delivers one private request at a time. It evaluates a checked expression against the request's inputs and reply, then commits the selected subscription or terminal result. It never loads this package to resume a run. An index and a list can be ordinary private inputs. The delivery service has no workflow instruction pointer, branch table or iteration logic.

## Waiting and reading

`sleep(ms)` builds `waitFor({ afterMs: ms })` and `sleepUntil(instant)` builds `waitFor({ at: instant })`. A query can race the same clock. Use `timeoutMs` for elapsed time or `until` for an absolute deadline. A restart preserves the original start of the wait. If time runs out the run fails with `Timeout` unless you supply an `onTimeout` branch.

`snapshot` reads an authorized query once. Select the fields to save in the continuation. A projection returns a list, `first()` can return no row, and an ungrouped aggregate produces one result. A plain TypeScript `const` binds an expression at build time. A request like `snapshot` or `applyAction` checkpoints its result.

```ts
const packages = query.from({ p: "Package" });
const total = snapshot(packages.aggregate(() => ({ items: count() })));
const boxes = snapshot(packages.select(({ p }) => ({ id: p.id })));
const labels = map({ box: boxes }, ({ box }) => box.id);
forEach(labels, (box) => applyAction("ship", { box }));
return { itemsAtStart: total.items, shipped: length(boxes) };
```

Each snapshot is independent. The two counts can differ if the set of packages changes between reads.

## Decisions and iteration

Use `caseWhen` for the first matching branch. The callbacks describe operations at build time. A receipt can choose the next action directly, without a separate delivery to evaluate the condition. A value used after a branch must be available on every path to that point.

```ts
caseWhen(
    { when: eq(parameters.priority, "urgent"), then: () => sleep(1_000) },
    { when: eq(parameters.priority, "normal"), then: () => sleep(60_000) },
    { else: () => sleep(300_000) }
);
applyAction("remind", { id: parameters.id });
```

For a loop with one action per item, `forEach(packages, row => applyAction("ship", { box: row.box }), { concurrency: 4 })`
requests bounded parallel delivery. The planner keeps conflicting or unknown accesses
in order. The receiving backend must provide safe replay and supply its own access
proof to overlap work. Each item commits independently. Use `atomic` when a group
of edits must commit together. Multi-step loops run in order.

Inspect `programEffects(ir, plan)` for dependencies, possible effects and declared
failure codes across every branch. `fail("Closed")` stops the current continuation.
A transport error remains distinct from an explicit program rejection.

`forEach` can iterate a list expression directly or take one keyed snapshot of a query. The compiler turns the loop into ordinary messages containing the selected rows, an index, and the values needed by later operations. After an item, a `CASE` expression compares the next index with the list length. It passes the next row to the body or continues after the loop. An empty snapshot goes straight to the continuation. Select only the columns you need and bound large queries, since the open loop carries its rows through every delivery.

For independent multi-step work, start a child workflow action for each job. The start receipt means the child was accepted. Use a single `waitFor` query over your jobs to choose when the parent can continue. The [child workflow example](../ontology-host/src/workflow-children.test.ts) creates the jobs in one transaction, starts three children, then waits for the batch to have no unfinished jobs. It fails on timeout. Each child retains its own subscription and history.

## Ownership and recovery

The submitting user owns the run. The activity query shows that user's runs. Later domain requests use the user's current access, so a permission change can prevent a later action from running.

Acceptance and creation of the private `WorkflowRun` share a transaction. The run owns a single private `next` subscription. A timer, query change, or expired delivery lease can wake it. The delivery service checks that the owner still holds the same subscription before committing a reply. Replacing or removing the property retires the old subscription transactionally. An obsolete reply cannot revive a run, although an external operation already sent can still take effect.

To choose a different owner or policy, use `programAction`. Its accepted and changed actions take an optional `delivery` parameter naming the proposed private action and assign `next: continueDelivery(delivery)`. This helper creates a subscription from the current private delivery or clears the property on completion. The receiving transaction validates the value and schedules the next wake when it commits. The default workflow module exports read access only. See the [reminder example](../ontology-host/src/atomic.test.ts).

An application that needs the final output can set `receive.completed` to a private action name. Declare a `result` struct parameter on that action. The release checks every terminal branch against the struct. On success, the action saves the projected result in the transaction that clears the subscription. See the [completion example](../ontology-host/src/completion.test.ts).

Use `atomic(({ createObject, updateObject, deleteObject }) => […])` to commit local object edits with the next checkpoint. The implementation must still match the installed program and the submitter must still be allowed to run the original action. A rejected edit rolls back the entire block. A wait or network call belongs outside the transaction. See the [review example](../ontology-host/src/atomic.test.ts).

A later remote operation has its own commit boundary. If its reply is lost and safe retry cannot be established, the run reports `uncertain`. Reconcile the external outcome before resubmitting.

For typed waits, function calls, streams and deployment examples, see the [host documentation](../ontology-host/README.md#workflows).
