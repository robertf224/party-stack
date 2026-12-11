/**
 * The scenario's ontology server, as a worker holds a replica on mobile: each ontology's owned
 * backend (standing in for the remote source) behind a replica route. The page's child views
 * send it their live queries, one request per screen and ontology, and receive only results.
 */
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { serveOntologyWorker } from "@party-stack/ontology-server/rpc/worker";
import { trackerScenario } from "@party-stack/ontology-ui-demo";
import { scenarioServer } from "@party-stack/ontology-ui/scenario";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { TraceRecording } from "@party-stack/runtime/tracing";
import { Effect, Fiber } from "effect";

// The page names the worker by the scenario's seed.
const seed = Number((self as unknown as { name: string }).name || 7);
Effect.runFork(
    serveOntologyWorker(scenarioServer(trackerScenario(seed))).pipe(
        Effect.flatMap(Fiber.join),
        Effect.scoped,
        Effect.provideService(TraceRecording, "live"),
        Effect.provide(Runtimes.layer(MemoryRuntime.layer)),
        Effect.provide(BrowserWorkerRunner.layer)
    )
);
