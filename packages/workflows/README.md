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

A committed start and its private acceptance record share a transaction. Each continuation owns one `wake` subscription. A time boundary, a change to the waiting query or an expired lease delivers the same private `resume` action. The action checks the current handle and version under the owner lock, then commits a replacement wake before running the instruction. A duplicate delivery gets no authority to resume. Finishing removes the handle. Only the activity projection is accessible to clients.

A later remote operation has its own commit boundary. If its reply is lost and safe retry cannot be established, the run reports `uncertain`. Reconcile the external outcome before resubmitting.

For typed waits, function calls, streams and deployment examples, see the [host documentation](../ontology-host/README.md#workflows).
