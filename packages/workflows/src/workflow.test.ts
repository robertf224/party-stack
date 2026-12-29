import { implementation, schema as s } from "@party-stack/ontology-spec";
import {
    readComponent,
    buildModule,
    decodeRelease,
    encodeRelease,
} from "@party-stack/ontology-storage/module";
import { expect, test } from "vite-plus/test";
import { workflows, workflowRun, workflowOntology } from "./index.js";

test("workflow authoring compiles to portable data without runtime registrations", () => {
    const library = workflows();
    const ontology = s.ontology({
        id: "requests",
        user: s.string(),
        actionTypes: () => ({
            start: s.actionType({ parameters: { ticket: s.string() }, returnType: workflowRun() }),
            notify: s.actionType({ parameters: { ticket: s.string() } }),
        }),
    });
    const pkg = implementation({
        ontology,
        actions: {
            start: {
                component: library.action,
                run: ({ parameters, sleep, applyAction }) => {
                    sleep(25);
                    applyAction("notify", parameters);
                },
            },
        },
    });
    const release = decodeRelease(encodeRelease(buildModule(pkg)));
    const ref = release.manifest.implementation.actions?.start;
    expect(ref?.kind).toBe("component");
    if (ref?.kind !== "component") throw new Error("missing component");
    expect(readComponent(release.artifacts[ref.component]!)).toMatchObject({
        name: "workflows",
        receive: { accepted: "accept", changed: "progress" },
        state: { ontology: { actionTypes: [{ name: "accept" }, { name: "progress" }] } },
    });
    expect(workflowOntology.objectTypes.map((t) => t.name)).toEqual(["WorkflowRun"]);
    expect(workflowOntology.objectTypes[0]!.properties.map((p) => p.name)).not.toContain("continuation");
});
