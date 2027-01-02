import {
    objectResult,
    coverageSelection,
    objectExecutor,
    queryData,
    readObjects,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplicaHost } from "@party-stack/ontology-host";
import { replicaResolver, makeOntologyServer } from "@party-stack/ontology-server";
import { Type } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Exit, Layer, PubSub, Scope, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyServerClient } from "./client.js";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { localClient } from "./local.js";
import type { OntologyReplica } from "./live/OntologyReplica.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyDefinition } from "@party-stack/ontology-spec";
import type { OntologyIR } from "@party-stack/ontology-spec";

const item = (extra: OntologyIR["objectTypes"][number]["properties"] = []) => ({
    name: "Item",
    displayName: "Item",
    pluralDisplayName: "Items",
    primaryKey: "id",
    properties: [{ name: "id", displayName: "ID", type: Type.string({}) }, ...extra],
});
const v1: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [item()],
};
const v2: OntologyIR = {
    ...v1,
    objectTypes: [item([{ name: "label", displayName: "Label", type: Type.string({}) }])],
};

const labelled = (ir: OntologyIR) =>
    ir.objectTypes[0]!.properties.some((property) => property.name === "label");

/** Metadata whose definition can be edited. Watches report each edit. */
const editableMetadata = (initial: OntologyIR) =>
    Effect.gen(function* () {
        let current = initial;
        const edits = yield* PubSub.unbounded<void>();
        const backend: OntologyBackendService = {
            ...makeMetadataBackend(initial),
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage)
                    return coverageSelection(requestDocument, requestSettings).pipe(
                        Effect.flatMap((subset) => {
                            return Effect.suspend(() => readObjects(makeMetadataBackend(current), subset));
                        }),
                        Effect.map((snapshot) => objectResult(snapshot))
                    );
                return (() => {
                    const document = requestDocument;
                    const settings = requestSettings;
                    return Effect.suspend(() => queryData(makeMetadataBackend(current), document, settings));
                })().pipe(Effect.map((data) => ({ data })));
            },

            watch: () =>
                Effect.map(PubSub.subscribe(edits), (subscription) =>
                    Stream.fromSubscription(subscription).pipe(Stream.as("reset" as const))
                ),
        };
        const edit = (next: OntologyIR) =>
            Effect.suspend(() => {
                current = next;
                return PubSub.publish(edits, undefined);
            });
        return { backend, edit };
    });

const stale = (live: OntologyReplica) =>
    new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("The view never became stale.")), 10_000);
        const check = () => {
            if (live.definition.get().status !== "stale") return;
            clearTimeout(timeout);
            unsubscribe();
            resolve();
        };
        const unsubscribe = live.definition.subscribe(check);
        check();
    });

test("an idle view over a replica that follows its definition becomes stale, and a reopened view uses the new one", async () => {
    const owner = Effect.runSync(Scope.make());
    try {
        const { server, metadata } = await Effect.runPromise(
            Scope.provide(
                Effect.gen(function* () {
                    const metadata = yield* editableMetadata(v1);
                    const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
                    const localReplicas = yield* makeReplicaHost({
                        resolve: {
                            items: {
                                definition: { kind: "dynamic", meta: metadata.backend },
                                onDefinitionChange: "reset",
                                backend: (ir) =>
                                    Effect.succeed(
                                        makeOntologyBackend({
                                            ir,
                                            name: "items",
                                            sourceId: "items",
                                            supportsIdempotency: true,
                                            executeFunction: () => Effect.void,
                                            execute: objectExecutor((request) =>
                                                Effect.map(compileObjectSubset(ir, request), (subset) => ({
                                                    complete: true,
                                                    rows: evaluateQuery(
                                                        [
                                                            {
                                                                key: "a",
                                                                value: labelled(ir)
                                                                    ? { id: "a", label: "x" }
                                                                    : { id: "a" },
                                                            },
                                                        ],
                                                        subset.query ?? {}
                                                    ),
                                                }))
                                            ),
                                            applyAction: (request) =>
                                                Effect.succeed({
                                                    operationId: request.id,
                                                    outcome: "committed" as const,
                                                }),
                                        })
                                    ),
                            },
                        },
                    }).pipe(Effect.provideContext(platform));
                    const server = yield* makeOntologyServer({
                        enableRealtime: true,
                        resolve: replicaResolver(localReplicas, { dangerouslyAllowInternalAccess: true }),
                    });
                    return { server, metadata };
                }),
                owner
            )
        );
        const client = await createOntologyServerClient(localClient(server, { ontology: "items" }));
        try {
            const live = await createOntologyReplica({ client });
            try {
                expect(
                    await live.query(queryBuilder<OntologyDefinition>().from({ item: "Item" }), {
                        readFrom: "replica",
                    })
                ).toMatchObject([{ id: "a" }]);
                expect(live.definition.get()).toEqual({ status: "current" });

                // No live query is mounted and no request fails: the view learns of the change by
                // watching the route's metadata.
                await Effect.runPromise(metadata.edit(v2));
                await stale(live);
                expect(live.definition.get()).toMatchObject({
                    status: "stale",
                    error: { kind: "SchemaMismatch" },
                });
            } finally {
                await live.cleanup();
            }
            const reopened = await createOntologyReplica({ client });
            try {
                expect(reopened.ir.objectTypes[0]!.properties.map((property) => property.name)).toEqual([
                    "id",
                    "label",
                ]);
                expect(reopened.definition.get()).toEqual({ status: "current" });
                expect(
                    await reopened.query(queryBuilder<OntologyDefinition>().from({ item: "Item" }), {
                        readFrom: "replica",
                    })
                ).toMatchObject([{ id: "a", label: "x" }]);
            } finally {
                await reopened.cleanup();
            }
        } finally {
            await client.cleanup();
        }
    } finally {
        await Effect.runPromise(Scope.close(owner, Exit.void));
    }
}, 20_000);
