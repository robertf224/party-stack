import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { build, encodeGraph } from "@party-stack/ontology-storage/module";
import { workflows, workflowRun, workflowOntology } from "@party-stack/workflows";
import { expect, test } from "vite-plus/test";

test("a fresh host without the workflow library runs the packaged actions and scopes their activity", () => {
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
    const app = implementation({
        ontology,
        actions: {
            schedule: {
                component: workflows().action,
                run: ({ parameters, sleep, applyAction }) => {
                    sleep(5);
                    applyAction("remind", parameters);
                },
            },
        },
    });
    const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../test/standalone.mjs", import.meta.url))],
        {
            input: JSON.stringify({
                graph: encodeGraph(build(app)),
                contract: ontology,
                activity: workflowOntology,
            }),
            encoding: "utf8",
            timeout: 15_000,
        }
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
}, 20_000);
