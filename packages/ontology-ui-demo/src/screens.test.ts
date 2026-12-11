import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
/**
 * Every screen's documents against a fixed scenario: each validates, its demand is what it says,
 * and each of its queries compiles and runs through LiveOntology. The dashboard's numbers are
 * checked against counts computed straight from the scenario's objects.
 */
import {
    ScreenInstance,
    analyzeBoundaries,
    analyzeDemand,
    componentLocals,
    evaluate,
    screenQueries,
    validateScreen,
} from "@party-stack/ontology-ui";
import { openScenario } from "@party-stack/ontology-ui/scenario";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { localIr, trackerIr } from "./ontology.js";
import { trackerScenario } from "./scenario.js";
import { screens, trackerApp } from "./screens.js";
import type { Issue } from "./ontology.js";
import type { OpenScenario, Scenario } from "@party-stack/ontology-ui/scenario";

const scenario: Scenario = trackerScenario(11, { people: 12, issues: 300, comments: 600 });
const issues = scenario.ontologies[""]!.objects.Issue as readonly Issue[];
const open = (issue: Issue) => ["backlog", "todo", "in_progress", "in_review"].includes(issue.status!);
let world: OpenScenario;
beforeAll(async () => {
    world = await openScenario(scenario);
});
afterAll(() => world.cleanup());

const params: Record<string, Record<string, unknown>> = {
    issue: { issueId: issues[0]!.issueId },
    project: { projectId: "project-atl" },
    person: { personId: "person-1" },
};
/** Runs every root query of a screen once, as the host would, and returns results by name. */
const load = async (name: keyof typeof screens) => {
    const instance = new ScreenInstance(screens[name], params[name] ?? {}, {
        navigate: () => {},
        back: () => {},
        runAction: () => Promise.resolve(),
        now: world.now,
    });
    const data: Record<string, unknown> = {};
    for (const { ontology, document } of instance.documents()) {
        const handle = world.ontologies[ontology]!.liveQuery(document, { inputs: instance.inputs() });
        Object.assign(data, await handle.ready);
    }
    return { instance, data };
};

describe("the tracker's documents", () => {
    test("validate, and name only screens and actions that exist", () => {
        for (const screen of Object.values(trackerApp.screens))
            expect(
                validateScreen(screen, {
                    screens: Object.keys(trackerApp.screens),
                    actions: trackerIr.actionTypes.map((a) => a.name),
                }),
                screen.id
            ).toEqual([]);
    });

    test("declare their data as valid query documents", () => {
        for (const screen of Object.values(trackerApp.screens))
            expect(() => Schema.decodeUnknownSync(QueryDocumentSchema)(screen.data), screen.id).not.toThrow();
    });

    test("catch a deleted issue on its screen, and leave only read failures to the screen", () => {
        expect(screens.issue.required).toEqual(["issue"]);
        const { uncaught, boundaries } = analyzeBoundaries(screens.issue);
        expect(uncaught).toEqual(["Unauthenticated", "Forbidden", "Unavailable", "RateLimited"]);
        // The comments wait in their own boundary, with their own loading view.
        expect(boundaries.find((b) => b.roots.includes("comments"))).toMatchObject({ loading: true });
    });

    test("declare their demand statically", () => {
        const demand = analyzeDemand(screens.issues, { "": trackerIr, local: localIr });
        expect(Object.keys(demand.objectTypes[""]!).sort()).toEqual(["Issue", "Person", "Project"]);
        expect(demand.objectTypes[""]!.Issue!.links).toEqual(["assignee", "project"]);
        expect(demand.queries.find((q) => q.name === "issues")).toMatchObject({
            limit: 60,
            inputs: ["filter", "search", "sort"],
        });
        expect(demand.actions.map((a) => a.action).sort()).toEqual([
            "addFavorite",
            "createIssue",
            "setIssueStatus",
        ]);
        expect(demand.screens).toEqual(["issue"]);
    });

    test.each(Object.keys(screens) as (keyof typeof screens)[])(
        "%s's queries compile and run",
        async (name) => {
            const { data } = await load(name);
            expect(Object.keys(data)).toEqual(screenQueries(screens[name]).map((q) => q.name));
        }
    );

    test("every issue list spreads the issue row's fragment, and renders it", () => {
        for (const [name, query] of [
            ["issues", "issues"],
            ["project", "issues"],
            ["person", "issues"],
        ] as const) {
            const screen = screens[name];
            const fragment = screen.components?.issueRow;
            expect(fragment, name).toBeDefined();
            const root = screenQueries(screen).find((q) => q.name === query)!;
            expect(
                root.query.select.map((s) => (s.kind === "selectCase" ? undefined : s.value.name)),
                name
            ).toEqual(fragment!.fields);
        }
    });

    test("an issue row's view gets only its fragment's fields", async () => {
        const { data } = await load("issues");
        const row = (data.issues as Record<string, unknown>[])[0]!;
        const locals = componentLocals(screens.issues.components!.issueRow!, { ...row, secret: 1 });
        expect(Object.keys(locals.issue as object)).toEqual(screens.issues.components!.issueRow!.fields);
    });

    test("a press on an issue row preloads the issue screen it opens", async () => {
        const { data } = await load("issues");
        const row = (data.issues as Record<string, unknown>[])[0]!;
        const component = screens.issues.components!.issueRow!;
        const item = Object.values(component.view.elements).find((element) => element.type === "listItem")!;
        const press = item.props!.press as { $commands: Parameters<ScreenInstance["preload"]>[0] };
        const preloaded: [string, Record<string, unknown>][] = [];
        const instance = new ScreenInstance(
            screens.issues,
            {},
            {
                navigate: () => {},
                back: () => {},
                runAction: () => Promise.resolve(),
                now: world.now,
                preload: (screen, values) => preloaded.push([screen, values]),
            }
        );
        instance.preload(press.$commands, componentLocals(component, row));
        expect(preloaded).toEqual([["issue", { issueId: row.issueId }]]);
    });

    test("the dashboard's numbers match the scenario", async () => {
        const { instance, data } = await load("dashboard");
        expect(data.totals).toMatchObject({
            open: issues.filter(open).length,
            inProgress: issues.filter((i) => i.status === "in_progress").length,
            urgent: issues.filter((i) => open(i) && i.priority === 1).length,
        });
        const stat = Object.values(screens.dashboard.view.elements).find(
            (element) => element.type === "stat" && element.props?.label === "Open issues"
        )!;
        const value = stat.props!.value as { $expr: Parameters<typeof evaluate>[0] };
        expect(evaluate(value.$expr, instance.scope(data))).toBe(issues.filter(open).length);
    });

    test("a project's issue list is filtered by its params and state", async () => {
        const { data } = await load("project");
        const rows = data.issues as { issueId: string; status: string }[];
        expect(rows.length).toBe(
            Math.min(25, issues.filter((i) => i.projectId === "project-atl" && open(i)).length)
        );
        expect(
            rows.every(
                (row) => row.issueId.startsWith("ATL-") && open({ issueId: "", status: row.status as never })
            )
        ).toBe(true);
    });
});
