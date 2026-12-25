import { LucideIcon } from "@party-stack/icons-lucide/react";
import { isValidElement, type ReactElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import {
    getOutboxActivity,
    layoutSchema,
    moveColumn,
    OntologyIcon,
    timestampPreview,
    typeDisplayName,
} from "./OntologyDevtools.js";
import {
    createOntologyDevtoolsPlugin,
    OntologyDevtoolsPanel,
    OntologyDevtoolsPluginName,
    ontologyDevtoolsTrigger,
    OntologyDevtoolsTrigger,
    type OntologyDevtoolsPanelProps,
} from "./index.js";
import type { OntologyReplica, OntologyIR, OntologyOutboxEntry } from "@party-stack/ontology";

describe("createOntologyDevtoolsPlugin", () => {
    it("creates a composable TanStack Devtools plugin", () => {
        const ontology = {} as OntologyReplica;
        const plugin = createOntologyDevtoolsPlugin({ ontology });

        expect(plugin.id).toBe("party-stack-ontology");
        expect(plugin.name).toBeTypeOf("function");
        expect(plugin.defaultOpen).toBeUndefined();
        expect(plugin.render).toBeTypeOf("function");

        if (typeof plugin.render !== "function") {
            throw new Error("Expected the plugin render property to be a function");
        }

        const panel = plugin.render({} as HTMLElement, {
            devtoolsOpen: true,
            theme: "light",
        }) as ReactElement<OntologyDevtoolsPanelProps>;

        expect(isValidElement(panel)).toBe(true);
        expect(panel.props).toMatchObject({ devtoolsOpen: true, theme: "light" });

        const Component = panel.type as (props: typeof panel.props) => ReactElement;
        const ontologyPanel = Component(panel.props) as ReactElement<OntologyDevtoolsPanelProps>;
        expect(ontologyPanel.type).toBe(OntologyDevtoolsPanel);
        expect(ontologyPanel.props).toMatchObject({ ontology, theme: "light" });

        if (typeof plugin.name !== "function") {
            throw new Error("Expected the plugin name property to be a function");
        }
        const title = plugin.name({} as HTMLElement, {
            devtoolsOpen: true,
            theme: "light",
        });
        expect(title.type).toBe(OntologyDevtoolsPluginName);
        expect(title.props).toMatchObject({ theme: "light" });
    });

    it("forwards plugin metadata and related meta ontology", () => {
        const metaOntology = {} as OntologyReplica;
        const plugin = createOntologyDevtoolsPlugin({
            ontology: {} as OntologyReplica,
            id: "custom-ontology",
            metaOntology,
            defaultOpen: true,
        });

        expect(plugin).toMatchObject({
            id: "custom-ontology",
            defaultOpen: true,
        });
        if (typeof plugin.render !== "function") {
            throw new Error("Expected a plugin renderer.");
        }
        const panel = plugin.render({} as HTMLElement, {
            devtoolsOpen: true,
            theme: "light",
        });
        const Component = panel.type as (props: typeof panel.props) => ReactElement;
        const ontologyPanel = Component(panel.props);
        expect(ontologyPanel.props).toMatchObject({
            metaOntology,
        });
    });

    it("exports the branded shell trigger separately", () => {
        const trigger = ontologyDevtoolsTrigger({} as HTMLElement, { theme: "dark" });

        expect(trigger.type).toBe(OntologyDevtoolsTrigger);
        expect(trigger.props).toMatchObject({ theme: "dark" });
    });
});

describe("OntologyIcon", () => {
    it("renders standard icons through the Lucide adapter", () => {
        const icon = OntologyIcon({ name: "ticket", className: "object-icon" });

        expect(isValidElement(icon)).toBe(true);
        expect(icon).toMatchObject({
            type: LucideIcon,
            props: {
                className: "object-icon",
                name: "ticket",
                style: undefined,
            },
        });
    });

    it("tints the icon with the ontology color when one is defined", () => {
        expect(OntologyIcon({ name: "ticket", color: "#2D72D2" })).toMatchObject({
            props: { style: { color: "#2D72D2" } },
        });
    });
});

describe("layoutSchema", () => {
    it("places every object type on a relationship-aware graph canvas", () => {
        const ir: OntologyIR = {
            types: [],
            objectTypes: ["Task", "User", "Project", "Comment"].map((name) => ({
                name,
                displayName: name,
                pluralDisplayName: `${name}s`,
                primaryKey: "id",
                properties: [],
            })),
            linkTypes: [
                {
                    id: "project-tasks",
                    source: {
                        objectType: "Task",
                        name: "tasks",
                        displayName: "Tasks",
                    },
                    target: {
                        objectType: "Project",
                        name: "project",
                        displayName: "Project",
                    },
                    foreignKey: "projectId",
                    cardinality: "many",
                },
            ],
            actionTypes: [],
            functions: [],
        };

        const layout = layoutSchema(ir);
        const project = layout.nodes.find((node) => node.objectType.name === "Project");
        const task = layout.nodes.find((node) => node.objectType.name === "Task");

        expect(layout.nodes.map((node) => node.objectType.name)).toEqual([
            "Task",
            "User",
            "Project",
            "Comment",
        ]);
        expect(new Set(layout.nodes.map((node) => `${node.x}:${node.y}`)).size).toBe(4);
        expect(layout.width).toBeGreaterThan(0);
        expect(layout.height).toBeGreaterThan(0);
        expect(project?.x).toBeLessThan(task?.x ?? 0);
        expect(layout.edges).toHaveLength(1);
        expect(layout.edges[0]!.label).toBe("one-to-many");
    });

    it("routes relationship arrows to the object card boundaries", () => {
        const objectTypes = ["Project", "Task"].map((name) => ({
            name,
            displayName: name,
            pluralDisplayName: `${name}s`,
            primaryKey: "id",
            properties: [],
        }));
        const ir: OntologyIR = {
            types: [],
            objectTypes,
            linkTypes: [
                {
                    id: "project-tasks",
                    source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
                    target: { objectType: "Project", name: "project", displayName: "Project" },
                    foreignKey: "projectId",
                    cardinality: "many",
                },
            ],
            actionTypes: [],
            functions: [],
        };

        const layout = layoutSchema(ir);
        const source = layout.nodes.find((node) => node.objectType.name === "Project");
        const target = layout.nodes.find((node) => node.objectType.name === "Task");
        const points = layout.edges[0]!.points;
        const touchesBoundary = (point: { x: number; y: number }, node: NonNullable<typeof source>) => {
            const onHorizontalEdge =
                (point.y === node.y || point.y === node.y + 176) &&
                point.x >= node.x &&
                point.x <= node.x + 230;
            const onVerticalEdge =
                (point.x === node.x || point.x === node.x + 230) &&
                point.y >= node.y &&
                point.y <= node.y + 176;
            return onHorizontalEdge || onVerticalEdge;
        };

        expect(source).toBeDefined();
        expect(target).toBeDefined();
        expect(touchesBoundary(points[0]!, source!)).toBe(true);
        expect(touchesBoundary(points.at(-1)!, target!)).toBe(true);
        expect(points.at(-1)).not.toEqual({
            x: target!.x + 115,
            y: target!.y + 88,
        });
    });
});

describe("property presentation", () => {
    it("describes named and container property types", () => {
        expect(
            typeDisplayName({
                kind: "optional",
                value: {
                    type: {
                        kind: "list",
                        value: {
                            elementType: { kind: "attachment", value: {} },
                        },
                    },
                },
            })
        ).toBe("List of Attachment (optional)");
        expect(typeDisplayName({ kind: "reference", value: { name: "EventTime" } })).toBe("EventTime");
        expect(typeDisplayName({ kind: "networkReference", value: { network: "directory" } })).toBe(
            "Network reference to directory"
        );
    });

    it("formats timestamps for display while retaining the exact value", () => {
        const preview = timestampPreview(new Date("2026-07-31T08:00:00.000Z"));

        expect(preview?.display).not.toBe("2026-07-31T08:00:00.000Z");
        expect(preview?.exact).toBe('"2026-07-31T08:00:00.000Z"');
    });
});

describe("getOutboxActivity", () => {
    function entry(overrides: Partial<OntologyOutboxEntry> = {}): OntologyOutboxEntry {
        return {
            id: "entry",
            sequence: 1,
            request: {
                actionTypeName: "save",
                idempotencyKey: "key",
                parameters: {},
            },
            status: "queued",
            createdAt: 0,
            attempts: 0,
            retryable: true,
            nextAttemptAt: 0,
            ...overrides,
        };
    }

    it("derives idle, draining, and blocked states", () => {
        expect(getOutboxActivity([])).toBe("idle");
        expect(getOutboxActivity([entry()])).toBe("draining");
        expect(getOutboxActivity([entry({ nextAttemptAt: Date.now() + 60_000 })])).toBe("draining");
        expect(getOutboxActivity([entry({ status: "sending" })])).toBe("draining");
        expect(
            getOutboxActivity([
                entry({ id: "blocked", sequence: 1, status: "blocked" }),
                entry({ id: "behind", sequence: 2 }),
            ])
        ).toBe("paused");
    });
});

describe("moveColumn", () => {
    it("moves one column before the drop target", () => {
        expect(moveColumn(["first", "second", "third", "fourth"], "fourth", "second")).toEqual([
            "first",
            "fourth",
            "second",
            "third",
        ]);
    });
});

it("shows field paths and unknown outcomes in the outbox error display", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { BackendError } = await import("@party-stack/ontology-backend");
    const { OutboxEntryCard } = await import("./OntologyDevtools.js");
    const markup = renderToStaticMarkup(
        createElement(OutboxEntryCard, {
            entry: {
                id: "example",
                sequence: 1,
                status: "blocked",
                createdAt: 0,
                attempts: 1,
                retryable: false,
                nextAttemptAt: 0,
                request: { actionTypeName: "createIssue", idempotencyKey: "example", parameters: {} },
                lastError: new BackendError({
                    operation: "applyAction",
                    kind: "ValidationFailed",
                    message: "Submission failed validation.",
                    retryable: false,
                    actionOutcome: "not-committed",
                    issues: [
                        {
                            path: ["project"],
                            code: "InvalidObjectReference",
                            message: "Choose a valid value.",
                        },
                    ],
                }),
            },
            outbox: {} as import("@party-stack/ontology").OntologyOutbox,
            now: 0,
        })
    );
    expect(markup).toContain("ValidationFailed");
    expect(markup).toContain("project");
    expect(markup).toContain("Choose a valid value.");
    expect(markup).toContain("Blocked");
});

it.each([
    ["sending", "forwarding", "Forwarding"],
    ["acknowledged", "forwarding", "Accepted by parent"],
    ["sending", "execution", "Sending"],
    ["acknowledged", "execution", "Reconciling"],
] as const)("distinguishes %s during %s as %s", async (status, attemptStage, label) => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { OutboxEntryCard } = await import("./OntologyDevtools.js");
    const markup = renderToStaticMarkup(
        createElement(OutboxEntryCard, {
            entry: {
                id: "entry",
                sequence: 1,
                status,
                attemptStage,
                createdAt: 0,
                attempts: 1,
                retryable: true,
                nextAttemptAt: 0,
                request: { actionTypeName: "save", idempotencyKey: "entry", parameters: {} },
            },
            outbox: {} as import("@party-stack/ontology").OntologyOutbox,
            now: 0,
        })
    );
    expect(markup).toContain(label);
    if (attemptStage === "forwarding") expect(markup).not.toContain("Reconciling");
});
