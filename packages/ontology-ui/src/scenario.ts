/**
 * Scenarios: a deterministic world for documents to render against. A scenario is ontology
 * definitions, their objects, and a clock; actions run their declared logic. With the same
 * scenario and the same documents, a screen renders the same way every time.
 *
 * A scenario runs the way a mobile app does. `scenarioServer` is what a worker holds: an owned
 * backend per ontology (standing in for the remote source), each behind a replica route, so the
 * worker's replica syncs from the source. The app opens a child view of each route
 * (`openScenarioViews`), a memory replica that asks the worker's replica to plan each document
 * (one request per document), syncs the rows of its small roots into its own store and
 * evaluates them and predicts its actions locally, and takes large roots' values as they are. `openScenario` does both in
 * process, through a local client. A web worker serves `scenarioServer` with
 * `@party-stack/ontology-server/rpc/worker`; an Expo worker the same way over its port.
 */
import { createLiveOntology, createOntologyClient } from "@party-stack/ontology";
import { executeAction } from "@party-stack/ontology-backend/actions";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import type {
    LiveOntology,
    OntologyDefinition,
    OntologyIR,
    OntologyServerClient,
} from "@party-stack/ontology";

export interface ScenarioOntology {
    readonly ir: OntologyIR;
    /** Rows by object type. */
    readonly objects: Readonly<Record<string, readonly Record<string, unknown>[]>>;
}

export interface Scenario {
    /** Keyed by the name documents use in `source.ontology`; `""` is the main ontology. */
    readonly ontologies: Readonly<Record<string, ScenarioOntology>>;
    /** The instant `now()` reads in views, as ISO 8601. */
    readonly clock: string;
    readonly seed?: number;
}

export interface OpenScenario {
    readonly ontologies: Readonly<Record<string, LiveOntology<OntologyDefinition>>>;
    readonly now: () => string;
    readonly cleanup: () => Promise<void>;
}

const routeName = (name: string) => (name === "" ? "main" : name);

/** The scenario's ontology server, as a worker serves it: a replica route per ontology. */
export function scenarioServer(scenario: Scenario) {
    return Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        const routes = yield* Effect.forEach(Object.entries(scenario.ontologies), ([name, ontology]) =>
            Effect.gen(function* () {
                const backend = yield* makeOwnedBackend({
                    namespace: `scenario-${routeName(name)}`,
                    ir: ontology.ir,
                    tables: yield* Memory.make(),
                    // Every action runs the logic its definition declares.
                    mutators: Object.fromEntries(
                        ontology.ir.actionTypes.map((action) => [
                            action.name,
                            (tx, request) =>
                                executeAction({ ir: ontology.ir, tx, request }).pipe(
                                    Effect.map((outcome) => outcome.result)
                                ),
                        ])
                    ),
                });
                yield* backend.storage.transaction((tx) =>
                    Effect.forEach(
                        Object.entries(ontology.objects),
                        ([objectType, rows]) => Effect.forEach(rows, (row) => tx.put(objectType, row)),
                        { discard: true }
                    )
                );
                return [
                    routeName(name),
                    {
                        kind: "replica" as const,
                        definition: { kind: "static" as const, ir: ontology.ir },
                        backend,
                        dangerouslyAllowInternalAccess: true,
                    },
                ] as const;
            })
        );
        return yield* makeOntologyServer({
            enableRealtime: true,
            routes: Object.fromEntries(routes),
        }).pipe(Effect.provideContext(platform));
    });
}

/**
 * The app's child views of a scenario's server, through `client`: memory replicas that sync the
 * rows their live queries read from the server's replicas, and evaluate them locally.
 */
export async function openScenarioViews(
    names: readonly string[],
    client: OntologyServerClient
): Promise<Readonly<Record<string, LiveOntology<OntologyDefinition>>>> {
    const views: Record<string, LiveOntology<OntologyDefinition>> = {};
    try {
        for (const name of names)
            views[name] = await createLiveOntology({
                client,
                ontology: routeName(name),
                writes: { defaultVisibility: "optimistic" },
            });
    } catch (cause) {
        await Promise.all(Object.values(views).map((view) => view.cleanup()));
        throw cause;
    }
    return views;
}

export async function openScenario(scenario: Scenario): Promise<OpenScenario> {
    const client = await createOntologyClient(localClient(scenarioServer(scenario)));
    let views: Readonly<Record<string, LiveOntology<OntologyDefinition>>>;
    try {
        views = await openScenarioViews(Object.keys(scenario.ontologies), client);
    } catch (cause) {
        await client.cleanup();
        throw cause;
    }
    return {
        ontologies: views,
        now: () => scenario.clock,
        cleanup: async () => {
            await Promise.all(Object.values(views).map((view) => view.cleanup()));
            await client.cleanup();
        },
    };
}
