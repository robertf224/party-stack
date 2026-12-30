# @party-stack/workflows

Use the library to implement an action with a durable program. The application declares the action parameters and decides who may submit it. The library adds its own private progress log. Its only public field in the start receipt is a string called `runId`.

```ts
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { workflows, workflowRun } from "@party-stack/workflows";

const jobs = workflows();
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

const app = implementation(ontology, {
    actionTypes: {
        schedule: jobs.workflow(({ parameters, sleep, applyAction }) => {
            sleep(60_000);
            applyAction("remind", parameters);
        }),
    },
});
const activity = jobs.activity(app);
```

Package the implementation with the ordinary module builder. A release contains the action's delivery graph, typed private state, two private receiver actions and a read projection. The host needs no workflow installation hook. Each delivery checks the submitting user's current access. The activity projection shows only that user's runs. A failed permission check can therefore prevent a later action from running.

A committed start and its private acceptance record share a transaction. Each continuation owns one `wake` subscription. On a time boundary, a change to the waiting query or an expired lease, the delivery engine checks the current handle and version under the owner lock. It commits a replacement wake before running the instruction. Finishing removes the handle. Clients see only the activity projection.

Use `when(condition, yes, no?)` for branches. Both callbacks describe instructions at build time. Only one path executes. A result is available after a join only if every incoming path provides it.

Use `atomic(({ createObject, updateObject, deleteObject }) => […])` to commit local object edits with the next checkpoint. The implementation must still match the installed program and the submitter must still be allowed to run the original action. A rejected edit rolls back the entire block. A wait or network call belongs outside the transaction. See the [review example](../ontology-host/src/atomic.test.ts).

A later remote operation has its own commit boundary. If its reply is lost and safe retry cannot be established, the run reports `uncertain`. Reconcile the external outcome before resubmitting.

For typed waits, function calls, streams and deployment examples, see the [host documentation](../ontology-host/README.md#workflows).
