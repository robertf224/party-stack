/**
 * The tracker on the web. Everything on screen comes from documents: this file only opens the
 * scenario and hands its LiveOntology views to the host with the DOM catalog.
 */
import { trackerApp, trackerScenario } from "@party-stack/ontology-ui-demo";
import { OntologyUiApp } from "@party-stack/ontology-ui-react";
import { domCatalog } from "@party-stack/ontology-ui-react/dom";
import { openScenario } from "@party-stack/ontology-ui/scenario";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

const root = createRoot(document.getElementById("root")!);
root.render(<p style={{ font: "14px system-ui", padding: 24, color: "#6b6b76" }}>Opening the scenario…</p>);

// `?screen=issue&issueId=ATL-1` opens a screen directly, for screenshots and tests.
const search = new URLSearchParams(location.search);
const screen = search.get("screen");
const params = Object.fromEntries([...search].filter(([key]) => key !== "screen" && key !== "seed"));
const started = performance.now();
const world = await openScenario(trackerScenario(Number(search.get("seed") ?? 7)));
Reflect.set(globalThis, "ontologyUiReady", { openedInMs: Math.round(performance.now() - started) });

root.render(
    <StrictMode>
        <OntologyUiApp
            app={trackerApp}
            catalog={domCatalog}
            ontologies={world.ontologies}
            now={world.now}
            {...(screen ? { initial: { screen, params } } : {})}
        />
    </StrictMode>
);
