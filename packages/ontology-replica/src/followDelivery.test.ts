import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { Effect, Exit, Schedule, Scope, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { makeReplica as makeFollowingReplica } from "./make.js";
import { sessionFixture as sessions } from "./testing.js";
import { editableMetadata, makeReplica as makeChild } from "./testing.js";
import type { TestParent as BoundParent } from "./testing.js";
import type { DeliveryFrame } from "@party-stack/ontology-backend/delivery";
import type { OntologyIR } from "@party-stack/ontology-spec";

const type = (name: string, extra: OntologyIR["objectTypes"][number]["properties"] = []) => ({
    name,
    displayName: name,
    pluralDisplayName: name,
    primaryKey: "id",
    properties: [{ name: "id", displayName: "Id", type: Type.string({}) }, ...extra],
});
const definition = (itemExtra: OntologyIR["objectTypes"][number]["properties"] = []): OntologyIR => ({
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [type("Item", itemExtra), type("Other")],
});
const v1 = definition();
const labelled = (ir: OntologyIR) =>
    ir.objectTypes.some((type) => type.properties.some(({ name }) => name === "label"));
// Item gains a property; Other is unchanged.
const v2 = definition([{ name: "label", displayName: "Label", type: Type.string({}) }]);

// A reopened child holds the demand its previous run released for `idleRetentionMs`, so it
// resumes with the same view: the parent re-sends only the types the definition changed, not rows
// the child is about to ask for again.
/**
 * A child receives a parent's rows, closes, and reopens with the same demand after the parent
 * reopens under a definition that changes only Item. Returns what the second child was sent.
 */
const reopen = (
    options: {
        readonly idleRetentionMs?: number;
        readonly pauseMs?: number;
        /** Whether the second child demands anything. Default true. */
        readonly demandAgain?: boolean;
    } = {}
) =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const rows = (ir: OntologyIR, objectType: string) =>
                    ["a", "b"].map((id) => ({
                        key: id,
                        value: { id, ...(objectType === "Item" && labelled(ir) ? { label: id } : {}) },
                    }));
                const metadata = yield* editableMetadata(v1);
                const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "parent" });
                const parent = yield* makeFollowingReplica({
                    definition: { kind: "dynamic", meta: metadata.backend },
                    backend: (ir) =>
                        Effect.succeed(
                            makeOntologyBackend({
                                ir,
                                name: "upstream",
                                sourceId: "upstream",
                                supportsIdempotency: false,
                                applyAction: () => Effect.die("Unexpected action"),
                                executeFunction: () => Effect.void,
                                execute: objectExecutor((request) =>
                                    Effect.map(compileObjectSubset(ir, request), (subset) => ({
                                        complete: true,
                                        rows: evaluateQuery(rows(ir, subset.objectType), subset.query ?? {}),
                                    }))
                                ),
                            })
                        ),
                    onDefinitionChange: "reset",
                }).pipe(Effect.provideService(Runtime, runtime));

                // The child talks to whichever engine the parent has open, as a server does.
                const delivered: { objectType: string; kind: string }[] = [];
                const streams = new Set<string>();
                const current = (): Record<string, unknown> => {
                    return { ...sessions(parent) };
                };
                const source = new Proxy({} as BoundParent, {
                    get: (_, key) => {
                        if (key === "openDelivery")
                            return (...args: Parameters<NonNullable<BoundParent["openDelivery"]>>) =>
                                Effect.map(
                                    (current().openDelivery as NonNullable<BoundParent["openDelivery"]>)(
                                        ...args
                                    ),
                                    (subscription) => ({
                                        ...subscription,
                                        frames: subscription.frames.pipe(
                                            Stream.tap((frame: DeliveryFrame) =>
                                                Effect.sync(() => {
                                                    streams.add(frame.streamId);
                                                    for (const change of frame.changes) {
                                                        const target =
                                                            change.kind === "put"
                                                                ? change.record
                                                                : change.ref;
                                                        if ("objectType" in target)
                                                            delivered.push({
                                                                objectType: target.objectType,
                                                                kind: change.kind,
                                                            });
                                                    }
                                                })
                                            )
                                        ),
                                    })
                                );
                        const value = current()[key as string];
                        return typeof value === "function" ? value.bind(current()) : value;
                    },
                });

                const childTables = yield* Memory.make();
                const openChild = (ir: OntologyIR, demand = true) =>
                    Effect.gen(function* () {
                        const scope = yield* Scope.make();
                        const child = yield* Scope.provide(
                            makeChild({
                                namespace: "child",
                                ir,
                                tables: childTables,
                                source,
                                execute: () => Effect.void,
                                onDefinitionChange: "reset",
                                ...(options.idleRetentionMs === undefined
                                    ? {}
                                    : { demand: { idleRetentionMs: options.idleRetentionMs } }),
                            }),
                            scope
                        );
                        if (demand) {
                            for (const objectType of ["Item", "Other"])
                                yield* Scope.provide(child.demand({ objectType }), scope);
                            for (const objectType of ["Item", "Other"])
                                yield* child.syncSubset({ objectType });
                        }
                        return { child, close: Scope.close(scope, Exit.void) };
                    });

                const first = yield* openChild(v1);
                expect((yield* first.child.loadSubset("Other")).length).toBe(2);
                expect(delivered.filter((entry) => entry.objectType === "Other").length).toBe(2);
                yield* first.close;
                if (options.pauseMs) yield* Effect.sleep(options.pauseMs);

                yield* metadata.edit(v2);
                yield* parent.definition.changes.pipe(Stream.filter(labelled), Stream.runHead);
                delivered.length = 0;

                if (options.demandAgain === false) {
                    const openedAt = Date.now();
                    const idle = yield* openChild(v2, false);
                    // The parent removes what left the child's view; wait until Other's rows have.
                    yield* Effect.suspend(() =>
                        delivered.filter((entry) => entry.objectType === "Other").length >= 2
                            ? Effect.void
                            : Effect.fail("waiting" as const)
                    ).pipe(Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 300 }));
                    const sent = {
                        delivered: [...delivered],
                        streams: streams.size,
                        removedAfterMs: Date.now() - openedAt,
                    };
                    yield* idle.close;
                    return sent;
                }
                const second = yield* openChild(v2);
                expect((yield* second.child.loadSubset("Item")).map((row) => row.value)).toEqual([
                    { id: "a", label: "a" },
                    { id: "b", label: "b" },
                ]);
                expect((yield* second.child.loadSubset("Other")).length).toBe(2);
                const sent = { delivered: [...delivered], streams: streams.size, removedAfterMs: 0 };
                yield* second.close;
                return sent;
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );

test("after its parent reopens under a new definition, a child receives only the changed types again", async () => {
    const { delivered, streams } = await reopen();
    // The child resumed its stream, and only Item's rows travelled again.
    expect(streams).toBe(1);
    expect(delivered.filter((entry) => entry.objectType === "Other")).toEqual([]);
    // Item's rows went again in the new shape. The parent cleared its own Item rows when it
    // reopened, so the child may first be told they are gone until the parent has them.
    expect(delivered.filter((entry) => entry.objectType === "Item" && entry.kind === "put").length).toBe(2);
});

test("a child that reopens after its idle window no longer holds its previous demand", async () => {
    // The released demand expired before the child reopened, so its view starts empty: the parent
    // removes Other's rows at once. Demand held again by mistake would keep them in view for the
    // idle window first.
    const { delivered, removedAfterMs } = await reopen({
        idleRetentionMs: 1_500,
        pauseMs: 1_600,
        demandAgain: false,
    });
    expect(removedAfterMs).toBeLessThan(1_000);
    expect(delivered.filter((entry) => entry.objectType === "Other").map((entry) => entry.kind)).toEqual([
        "remove",
        "remove",
    ]);
});
