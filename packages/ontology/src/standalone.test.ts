import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectModule } from "@party-stack/connect/server";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { eq, user, literal } from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph } from "@party-stack/ontology-storage/module";
import { workflows, workflowRun, workflowOntology } from "@party-stack/workflows";
import { expect, test } from "vite-plus/test";

test("a fresh host with neither application package can run workflow and Connect releases", () => {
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
            schedule: workflows().workflow(({ parameters, sleep, applyAction }) => {
                sleep(5);
                applyAction("remind", parameters);
            }),
        },
    });
    const { connections } = connectModule({
        manage: eq(user(), literal("alice")),
        useShared: eq(user(), literal("bob")),
        egress: { data: { objectType: "OAuthConnection", serviceInstance: "api", pathPrefix: "/records" } },
    })({
        serviceUser: "issuer",
        instances: [
            {
                id: "api",
                title: "Remote",
                service: "test",
                instanceUrl: "https://service.test",
                oauth: { token: "/token", authentication: "client_secret_basic" },
            },
        ],
        applications: [
            {
                id: "service",
                serviceInstance: "api",
                title: "Data",
                flow: "client-credentials",
                clientId: "test-client",
            },
        ],
    });
    const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../test/standalone.mjs", import.meta.url))],
        {
            input: JSON.stringify({
                graph: encodeGraph(build(app)),
                connections: encodeGraph(build(connections)),
                contract: ontology,
                activity: workflowOntology,
            }),
            encoding: "utf8",
            timeout: 15_000,
        }
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
}, 20_000);
