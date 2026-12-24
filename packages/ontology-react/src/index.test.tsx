import { Effect } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { AuthenticationProvider } from "./authentication.js";
import { OntologyProvider, OntologyEnvironmentProvider, useOntology, useLiveQuery } from "./index.js";
import type { OntologyReplica } from "@party-stack/ontology";

test("a borrowed ontology supplies a snapshot during SSR without acquiring demand", () => {
    const snapshot = { status: "ready", data: { tasks: [] }, completeness: "complete" } as const;
    const ontology = {
        liveQuery: () => ({
            getSnapshot: () => snapshot,
            subscribe: () => {
                throw Error("SSR subscribed");
            },
        }),
    } as unknown as OntologyReplica;
    function Child() {
        expect(useOntology()).toBe(ontology);
        expect(useLiveQuery({ select: [] })).toBe(snapshot);
        return <span>Connected</span>;
    }
    expect(
        renderToStaticMarkup(
            <OntologyProvider ontology={ontology}>
                <Child />
            </OntologyProvider>
        )
    ).toBe("<span>Connected</span>");
});

test("server rendering construction props does not construct a replica", () => {
    expect(
        renderToStaticMarkup(
            <OntologyProvider
                ir={{ types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] }}
                backend={Effect.sync(() => {
                    throw new Error("Server rendering must not acquire browser resources.");
                })}
            />
        )
    ).toBe("");
});

test("server rendering an environment opens neither transport nor selected views", () => {
    let opened = 0;
    const html = renderToStaticMarkup(
        <OntologyEnvironmentProvider
            client={Effect.sync(() => {
                opened++;
                return { ontology: () => Effect.die("SSR must not select a browser ontology.") };
            })}
        >
            <OntologyProvider ontology="connect" />
            <OntologyProvider ontology="issues" />
            <OntologyProvider
                ontology={{
                    root: "issues",
                    path: [
                        {
                            parent: "tenant",
                            reference: {
                                id: "draft",
                                ontology: "editor",
                                source: { objectType: "Issue", primaryKey: "1", property: "editor" },
                            },
                        },
                    ],
                }}
            >
                <span>A saved address still needs to open.</span>
            </OntologyProvider>
        </OntologyEnvironmentProvider>
    );
    expect(html).toBe("");
    expect(opened).toBe(0);
});

test("Connect setup does not open a command client or view during server rendering", () => {
    let selected = false;
    expect(
        renderToStaticMarkup(
            <OntologyEnvironmentProvider
                client={{
                    ontology: () => {
                        selected = true;
                        return Effect.die("SSR must not select Connect");
                    },
                }}
            >
                <AuthenticationProvider />
            </OntologyEnvironmentProvider>
        )
    ).toBe("");
    expect(selected).toBe(false);
});
