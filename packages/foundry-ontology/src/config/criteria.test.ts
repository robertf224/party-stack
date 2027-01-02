import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { eq } from "@party-stack/ontology-spec/query";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { foundryTarget } from "./index.js";

const destination = {
    submissionCriteria: { createNote: "ri.actions.main.action-type.create-note" },
    ontologyBranchRid: "ri.ontology.main.branch.staging",
    expectedOntologyVersion: "v1",
};
const release = build(
    implementOntology(
        s.ontology({
            id: "Notes",
            actionTypes: {
                createNote: s.actionType({
                    parameters: { category: s.string() },
                    checks: [
                        {
                            code: "Draft",
                            message: "Drafts only",
                            test: ({ category }) => eq(category, "draft"),
                        },
                    ],
                }),
            },
        })
    )
);
const target = (deploy = destination) =>
    foundryTarget({
        baseUrl: "https://foundry.example",
        ontologyRid: "ri.ontology.main.ontology.notes",
        connection: {},
        deploy,
    });

test("a criteria deployment plans the exact existing action, branch and version before connecting", async () => {
    const plan = await Effect.runPromise(target().plan(release));
    expect(plan.blockers).toEqual([]);
    expect(plan.submissionCriteria).toMatchObject({
        ontologyBranchRid: destination.ontologyBranchRid,
        expectedOntologyVersion: "v1",
        actions: [
            {
                actionTypeRid: destination.submissionCriteria.createNote,
                action: { name: "createNote", checks: [{ code: "Draft" }] },
            },
        ],
    });
    for (const wrong of [
        { ...destination, expectedOntologyVersion: "" },
        { ...destination, submissionCriteria: { createNote: "" } },
    ]) {
        expect((await Effect.runPromise(target(wrong).plan(release))).blockers).not.toEqual([]);
    }
});
test("a stale review is refused before acquiring credentials", async () => {
    const deploy = target().deploy!;
    const failure = await Effect.runPromise(
        Effect.scoped(Effect.flip(deploy(release, "review-of-another-branch"))).pipe(
            Effect.provide(Platform.layer(MemoryRuntime.layer))
        )
    );
    expect(failure).toBeInstanceOf(TypeError);
    expect(String(failure)).toMatch(/Review this branch/);
});

test("only an explicit empty set can retire the last managed submission check", async () => {
    const plan = (explicit: boolean) => {
        const contract = s.ontology({
            id: "Notes",
            actionTypes: {
                createNote: s.actionType({
                    parameters: { category: s.string() },
                    ...(explicit && { checks: [] }),
                }),
            },
        });
        return Effect.runPromise(target().plan(build(implementOntology(contract))));
    };
    const clear = await plan(true);
    expect(clear.blockers).toEqual([]);
    expect(clear.submissionCriteria?.actions[0]?.action.checks).toEqual([]);
    expect((await plan(false)).blockers.join(" ")).toMatch(/explicit checks/);
});
