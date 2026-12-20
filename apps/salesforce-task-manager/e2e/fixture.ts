// Test-only replacement for the app's authentication and transport module.
import { makeOntologyReplica, type MetaOntology } from "@party-stack/ontology";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import metaOntology from "@party-stack/ontology-spec/meta";
import { MemoryRuntime, Runtimes, Runtime } from "@party-stack/runtime";
import { Effect, Exit, Layer, Scope } from "effect";
import { Temporal } from "temporal-polyfill";
import { taskSeed, startMs } from "../scripts/taskSeed";
import ontology from "../src/ontology/ontology";
import type { SalesforceOntologies } from "../src/app/salesforce";
import type { SalesforceTaskManagerOntology } from "../src/ontology/generated/types";

const scope = Effect.runSync(Scope.make());
export const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
export function connectSalesforce(): Promise<never> {
    throw new Error("No external connections in a board scenario");
}

export function restoreSalesforceOntologies(): Promise<SalesforceOntologies> {
    const params = new URLSearchParams(location.search);
    const count = Number(params.get("count"));
    const seed = Number(params.get("seed"));
    const rows = taskSeed(count, seed);
    return Effect.runPromise(
        Scope.provide(
            Effect.gen(function* () {
                const context = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
                return yield* Effect.gen(function* () {
                    const owner = yield* (yield* Runtimes).acquire({ owner: "scenario", namespace: "tasks" });
                    const backend = yield* makeOwnedBackend({ ir: ontology, mutators: {} }).pipe(
                        Effect.provideService(Runtime, owner)
                    );
                    yield* backend.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            for (const name of rows.objectTypes)
                                for (const row of rows.rows(name)) yield* tx.put(name, row);
                        })
                    );
                    const data = yield* makeOntologyReplica<SalesforceTaskManagerOntology>({
                        id: "board",
                        ir: ontology,
                        backend,
                    });
                    const meta = yield* makeOntologyReplica<MetaOntology>({
                        id: "meta",
                        ir: metaOntology,
                        backend: makeMetadataBackend(ontology),
                    });
                    const promote = (index: number) =>
                        Effect.runPromise(
                            backend.storage.transaction((tx) => {
                                const timestamp = Temporal.Instant.fromEpochMilliseconds(
                                    startMs + (count + index) * 1000
                                );
                                return tx.put("Task", {
                                    ...rows.row("Task", index),
                                    CreatedDate: timestamp,
                                    LastModifiedDate: timestamp,
                                });
                            })
                        );
                    Reflect.set(window, "promote", promote);
                    return { data, meta, userId: rows.key("User", 0) };
                }).pipe(Effect.provideContext(context));
            }),
            scope
        )
    );
}
