import { provide, implementOntology, schema as s } from "@party-stack/ontology-spec";
import {
    readActivity,
    buildModule,
    decodeRelease,
    encodeRelease,
} from "@party-stack/ontology-storage/module";
import { expect, test } from "vite-plus/test";
import { workflows, workflowRun, workflowOntology } from "./index.js";

test("workflow authoring compiles to portable data without runtime registrations", () => {
    const library = provide(workflows);
    const ontology = s.ontology({
        id: "requests",
        user: s.string(),
        actionTypes: () => ({
            start: s.actionType({ parameters: { ticket: s.string() }, returnType: workflowRun() }),
            notify: s.actionType({ parameters: { ticket: s.string() } }),
        }),
    });
    const pkg = implementOntology(ontology, {
        actionTypes: {
            start: library.workflow(({ parameters, sleep, applyAction }) => {
                if (false) {
                    // @ts-expect-error the action type determines the inputs
                    void parameters.missing;
                    // @ts-expect-error calls use the enclosing ontology
                    applyAction("missing", {});
                    // @ts-expect-error ticket is a string
                    applyAction("notify", { ticket: 7 });
                }
                sleep(25);
                applyAction("notify", parameters);
            }),
        },
    });
    const release = decodeRelease(encodeRelease(buildModule(pkg)));
    const ref = release.manifest.implementation.actionTypes?.start;
    expect(ref?.kind).toBe("private");
    if (ref?.kind !== "private") throw new Error("missing program");
    expect(readActivity(release.artifacts[ref.activity]!)).toMatchObject({
        name: "workflows",
        receive: { accepted: "accept", changed: "progress" },
        state: { ontology: { actionTypes: [{ name: "accept" }, { name: "progress" }] } },
    });
    expect(workflowOntology.objectTypes.map((t) => t.name)).toEqual(["WorkflowRun"]);
    expect(workflowOntology.objectTypes[0]!.properties.map((p) => p.name)).not.toContain("continuation");
});
