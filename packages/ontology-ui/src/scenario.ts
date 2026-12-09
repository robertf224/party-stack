/**
 * Scenarios: a deterministic world for documents to render against. A scenario is ontology
 * definitions, their objects, and a clock; actions run their declared logic. With the same
 * scenario and the same documents, a screen renders the same way every time.
 *
 * Opening one starts an in-process party-stack ontology server over memory storage, with one
 * owned route per ontology, and opens a LiveOntology view of each through a local client: the
 * same protocol, replica and collections an app uses against a remote server.
 */
import { createLiveOntology, createOntologyClient } from "@party-stack/ontology";
import { executeAction } from "@party-stack/ontology-backend/actions";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import type { LiveOntology, OntologyDefinition, OntologyIR } from "@party-stack/ontology";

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

export async function openScenario(scenario: Scenario): Promise<OpenScenario> {
    const server = Effect.gen(function* () {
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
                    { kind: "owned" as const, backend, dangerouslyAllowInternalAccess: true },
                ] as const;
            })
        );
        return yield* makeOntologyServer({
            enableRealtime: true,
            routes: Object.fromEntries(routes),
        }).pipe(Effect.provideContext(platform));
    });
    const client = await createOntologyClient(localClient(server));
    const views: Record<string, LiveOntology<OntologyDefinition>> = {};
    try {
        for (const name of Object.keys(scenario.ontologies))
            views[name] = await createLiveOntology({
                client,
                ontology: routeName(name),
                writes: { defaultVisibility: "optimistic" },
            });
    } catch (cause) {
        await Promise.all(Object.values(views).map((view) => view.cleanup()));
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
