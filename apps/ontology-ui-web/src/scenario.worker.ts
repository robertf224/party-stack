/**
 * The scenario's server, its LiveOntology views and their live queries, in a worker. The page
 * receives only query results, so it does no query work on its thread.
 */
import { trackerScenario } from "@party-stack/ontology-ui-demo";
import { openScenario } from "@party-stack/ontology-ui/scenario";
import { messagePort, serveLiveOntologies } from "@party-stack/ontology/remote";

// The page names the worker by the scenario's seed.
const seed = Number((self as unknown as { name: string }).name || 7);
// Listen at once: requests wait for the views to open.
serveLiveOntologies(
    openScenario(trackerScenario(seed)).then((world) => world.ontologies),
    messagePort(self as unknown as Parameters<typeof messagePort>[0])
);
