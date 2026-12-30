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

Package the implementation with the ordinary module builder. The authoring compiler lowers each body to subscription bindings. A release carries those bindings, typed private state, private receiver actions and a read projection. The host needs no workflow installation hook. Each delivery checks the submitting user's current access. The activity projection shows only that user's runs. A failed permission check can therefore prevent a later action from running.

A committed start and its private acceptance record share a transaction. Each `WorkflowRun` owns a single private `next` subscription. On a time boundary, a change to the waiting query or an expired lease, the delivery engine checks the current handle and version under the owner lock. A claim advances the private version without rewriting the application object. A worker taking over an expired lease replaces the handle before dispatch. The module records `running` when an external call or action is dispatched. Finishing clears the property. The handle holds a private checkpoint with its binding, the values needed by later requests and any outstanding dispatch receipt. There is no independent workflow wake. The workflow module creates or replaces its own subscription via `continueDelivery(resumeToken)`. The token is valid only in the transaction of the receiving action.

An application can use `programAction` to choose its own owner and policies. Both lifecycle actions accept an optional, single-use `resumeToken` and write `next: continueDelivery(resumeToken)`. The helper compiles to an ordinary `caseWhen` expression that calls `subscribe` when a token is present and clears the property on completion. The writer validates the token against the current private action and schedules the wake when the owner commits. Exporting an action that removes the owner or clears the property retires the continuation in that same transaction. A late reply cannot restart the program. An external operation already sent can still take effect. The default workflow module exposes read access only. See the [reminder example](../ontology-host/src/atomic.test.ts).

An application that needs the final output can set `receive.completed` to a private action name. Declare a `result` struct parameter on that action. The release checks every terminal branch against the struct. On success, the action saves the projected result in the transaction that clears the subscription. The public start receipt still contains just the run ID. See the [completion example](../ontology-host/src/completion.test.ts).

Use `when(condition, yes, no?)` for branches. Both callbacks describe instructions at build time. Only one path executes. A result is available after a join only if every incoming path provides it.

Use `atomic(({ createObject, updateObject, deleteObject }) => […])` to commit local object edits with the next checkpoint. The implementation must still match the installed program and the submitter must still be allowed to run the original action. A rejected edit rolls back the entire block. A wait or network call belongs outside the transaction. See the [review example](../ontology-host/src/atomic.test.ts).

A later remote operation has its own commit boundary. If its reply is lost and safe retry cannot be established, the run reports `uncertain`. Reconcile the external outcome before resubmitting.

For typed waits, function calls, streams and deployment examples, see the [host documentation](../ontology-host/README.md#workflows).
