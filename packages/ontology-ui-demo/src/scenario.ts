/**
 * The demo's scenario: thousands of made-up, linked objects, generated from a seed, and a fixed
 * clock. The same seed always produces the same world.
 */
import { localIr, statuses, trackerIr } from "./ontology.js";
import type { Comment, Issue, IssueStatus, Label, Person, Project } from "./ontology.js";
import type { Scenario } from "@party-stack/ontology-ui/scenario";

export const CLOCK = "2026-12-01T12:00:00.000Z";
/** The ontologies a tracker scenario opens: the tracker (`""`) and the device-local one. */
export const trackerOntologies = ["", "local"] as const;

/** A small deterministic PRNG (mulberry32). */
const random = (seed: number) => {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const firstNames = [
    "Ada",
    "Bram",
    "Cleo",
    "Dov",
    "Esme",
    "Finn",
    "Gia",
    "Hugo",
    "Iris",
    "Jude",
    "Kai",
    "Lena",
    "Milo",
    "Nora",
    "Otto",
    "Pia",
    "Quin",
    "Rosa",
    "Sami",
    "Tess",
    "Uma",
    "Vik",
    "Wren",
    "Yara",
];
const lastNames = [
    "Abbott",
    "Bishop",
    "Castillo",
    "Dunn",
    "Ellis",
    "Frost",
    "Garza",
    "Hale",
    "Ingram",
    "Joyce",
    "Keller",
    "Lowe",
    "Moreno",
    "Nash",
    "Ortiz",
    "Price",
    "Quill",
    "Reyes",
    "Stone",
    "Tate",
];
const teams = ["Platform", "Mobile", "Web", "Data", "Design", "Infrastructure"];
const roles = [
    "Engineer",
    "Senior engineer",
    "Staff engineer",
    "Designer",
    "Product manager",
    "Engineering manager",
];
const projectNames: [string, string, string][] = [
    ["ATL", "Atlas", "New navigation and information architecture"],
    ["BRZ", "Breeze", "Offline-first sync for field teams"],
    ["CMT", "Comet", "Faster search across every workspace"],
    ["DUN", "Dune", "Billing and usage metering"],
    ["EMB", "Ember", "Design system refresh"],
    ["FJD", "Fjord", "Data pipeline reliability"],
    ["GLD", "Glade", "Onboarding and activation"],
    ["HRB", "Harbor", "Mobile app performance"],
];
const projectColors = [
    "#5b5bd6",
    "#0d9488",
    "#d97706",
    "#db2777",
    "#2563eb",
    "#16a34a",
    "#9333ea",
    "#dc2626",
];
const labels: [string, string][] = [
    ["Bug", "danger"],
    ["Feature", "accent"],
    ["Improvement", "success"],
    ["Tech debt", "warning"],
    ["Performance", "warning"],
    ["Accessibility", "accent"],
    ["Security", "danger"],
    ["Docs", "neutral"],
    ["Design", "accent"],
    ["Research", "neutral"],
];
const verbs = [
    "Fix",
    "Add",
    "Refactor",
    "Investigate",
    "Remove",
    "Speed up",
    "Document",
    "Redesign",
    "Migrate",
    "Test",
    "Polish",
    "Harden",
];
const objects = [
    "retry logic",
    "empty state",
    "settings page",
    "sync queue",
    "search ranking",
    "invoice export",
    "onboarding checklist",
    "avatar upload",
    "keyboard shortcuts",
    "dark mode",
    "audit log",
    "webhook delivery",
    "date picker",
    "push notifications",
    "CSV import",
    "permissions model",
    "cache invalidation",
    "error boundary",
    "rate limiter",
    "session timeout",
];
const contexts = [
    "on slow networks",
    "for large workspaces",
    "in the mobile app",
    "after login",
    "for new teams",
    "on Android",
    "in the admin console",
    "when offline",
    "for screen readers",
    "under load",
    "",
    "",
    "",
];
const commentBodies = [
    "I can reproduce this locally.",
    "Looks good to me.",
    "Can we split this into two changes?",
    "Added a test for the edge case.",
    "Blocked on the API change.",
    "Shipped behind a flag.",
    "Do we have numbers on how often this happens?",
    "This also affects the web app.",
    "Moving to next cycle.",
    "Paired on this today, almost done.",
    "The fix is in review.",
    "Let's sync on the approach tomorrow.",
];

const pick = <T>(rand: () => number, values: readonly T[]): T => values[Math.floor(rand() * values.length)]!;
const DAY = 86_400_000;

export interface ScenarioSize {
    readonly people: number;
    readonly issues: number;
    readonly comments: number;
}

export function trackerScenario(
    seed = 7,
    size: ScenarioSize = { people: 48, issues: 3200, comments: 8000 }
): Scenario {
    const rand = random(seed);
    const clock = Date.parse(CLOCK);
    const iso = (ms: number) => new Date(Math.min(ms, clock)).toISOString();

    const people: Person[] = Array.from({ length: size.people }, (_, i) => {
        const name = `${firstNames[i % firstNames.length]} ${lastNames[(i * 7) % lastNames.length]}`;
        return {
            personId: `person-${i + 1}`,
            name,
            email: `${name.toLowerCase().replace(" ", ".")}@example.com`,
            team: teams[Math.floor(Math.pow(rand(), 1.5) * teams.length)]!,
            role: pick(rand, roles),
        };
    });
    const projects: Project[] = projectNames.map(([key, name, summary], i) => ({
        projectId: `project-${key.toLowerCase()}`,
        key,
        name,
        summary,
        color: projectColors[i]!,
        leadId: people[(i * 5) % people.length]!.personId,
        state: i < 6 ? "active" : i === 6 ? "paused" : "planned",
    }));
    const labelRows: Label[] = labels.map(([name, tone], i) => ({ labelId: `label-${i + 1}`, name, tone }));

    const counters = new Map<string, number>();
    const issues: Issue[] = Array.from({ length: size.issues }, () => {
        // Some projects are much busier than others.
        const project = projects[Math.floor(Math.pow(rand(), 1.6) * projects.length)]!;
        const number = (counters.get(project.key!) ?? 0) + 1;
        counters.set(project.key!, number);
        const created = clock - Math.floor(rand() * 150 * DAY);
        const age = (clock - created) / (150 * DAY);
        // Older issues are more likely to be finished.
        const roll = rand();
        const status: IssueStatus =
            roll < age * 0.55 ? "done" : roll < age * 0.6 ? "canceled" : pick(rand, statuses.slice(0, 4));
        const context = pick(rand, contexts);
        return {
            issueId: `${project.key}-${number}`,
            key: `${project.key}-${number}`,
            title: `${pick(rand, verbs)} ${pick(rand, objects)}${context ? ` ${context}` : ""}`,
            description:
                "Generated for the demo scenario. Describe the problem, the expected behaviour and how to reproduce it.",
            status,
            priority: 1 + Math.floor(Math.pow(rand(), 0.7) * 4),
            projectId: project.projectId,
            ...(rand() < 0.88
                ? { assigneeId: people[Math.floor(Math.pow(rand(), 1.3) * people.length)]!.personId }
                : {}),
            ...(rand() < 0.8 ? { labelId: pick(rand, labelRows).labelId } : {}),
            estimate: pick(rand, [1, 1, 2, 2, 3, 3, 5, 8]),
            createdAt: iso(created),
            updatedAt: iso(created + rand() * (clock - created)),
        };
    });
    const comments: Comment[] = Array.from({ length: size.comments }, (_, i) => {
        const issue = issues[Math.floor(Math.pow(rand(), 2) * issues.length)]!;
        const created = Date.parse(issue.createdAt!);
        return {
            commentId: `comment-${i + 1}`,
            issueId: issue.issueId,
            authorId: pick(rand, people).personId,
            body: pick(rand, commentBodies),
            createdAt: iso(created + rand() * (clock - created)),
        };
    });

    return {
        clock: CLOCK,
        seed,
        ontologies: {
            "": {
                ir: trackerIr,
                objects: {
                    Project: projects,
                    Person: people,
                    Label: labelRows,
                    Issue: issues,
                    Comment: comments,
                },
            },
            local: { ir: localIr, objects: { Favorite: [] } },
        },
    };
}

/** The person the demo signs in as. */
export const CURRENT_USER = "person-1";
