import { it } from "@effect/vitest";
import { loadDefinition, makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { makeNetworkConnectivity, Platform, Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect, Layer } from "effect";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { original, oldTasks } from "./examples/module.js";
import { makeOntologyReplica } from "./live/OntologyReplica.js";
import { loadTrustedJavaScript } from "./module-node.js";
import {
    implementOntology,
    buildModule,
    encodeRelease,
    decodeRelease,
    deploy,
    resolveRelease,
} from "./module.js";

const editHandler = {
    javascript:
        'export function edit({task,priority}){return {edits:[{kind:"update",objectType:"Task", key:task,changes:{priority:"verified:"+priority}}]}}',
};
const tasks = s.ontology({
    objectTypes: {
        Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), priority: s.string() } }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        create: s.actionType({
            parameters: { id: s.string(), priority: s.string() },
            program: (args) => [createObject("Task", args)],
        }),
        edit: s.actionType({
            parameters: { task: objectReference("Task"), priority: s.string() },
            prediction: ({ task, priority }) => [updateObject(task, { priority })],
        }),
    }),
});
const release = buildModule(implementOntology(tasks, { actionTypes: { edit: editHandler } }));
const server = () => makeTestRuntime(memoryRuntimeFixture("host", "module-actions"));

it.live(
    "a replica predicts offline with a prediction from Meta and reconciles the owner's private edit",
    () =>
        Effect.gen(function* () {
            const runtime = yield* server();
            const installed = yield* deploy(decodeRelease(encodeRelease(release)), {
                loadJavaScript: loadTrustedJavaScript,
            }).pipe(Effect.provideService(Runtime, runtime));
            const backend = yield* installed.open;
            const metadata = yield* loadDefinition(makeMetadataBackend(backend.storage.ir));
            const edit = metadata.actionTypes.find((a) => a.name === "edit")!;
            expect(edit.program).toBeUndefined();
            expect(edit.prediction?.edits).toEqual(
                original.actionTypes.find((a) => a.name === "edit")?.program?.edits
            );
            expect(JSON.stringify(metadata)).not.toContain("verified:");
            yield* backend.applyAction({
                name: "create",
                id: "seed",
                parameters: { id: "A", priority: "1" },
            });
            const connectivity = yield* makeNetworkConnectivity(true);
            const device = Platform.layer(
                Layer.effect(
                    Runtime,
                    makeTestRuntime({ ...memoryRuntimeFixture("device", "test"), connectivity })
                )
            );
            yield* Effect.gen(function* () {
                const replica = yield* makeOntologyReplica({
                    ir: metadata as typeof tasks,
                    backend: { ...backend, networks: ["internet"] },
                });
                expect(yield* replica.query(oldTasks, { readFrom: "replica" })).toEqual([
                    { id: "A", priority: "1" },
                ]);
                yield* connectivity.set(false);
                yield* replica.actions.edit.enqueue(
                    { task: "A", priority: "3" },
                    { visibility: "optimistic", idempotencyKey: "edit" }
                );
                expect(yield* replica.query(oldTasks, { readFrom: "local" })).toEqual([
                    { id: "A", priority: "3" },
                ]);
                expect(yield* replica.outbox.entries).toHaveLength(1);
                yield* connectivity.set(true);
                yield* replica.outbox.wait("edit");
                expect(yield* replica.outbox.entries).toEqual([]);
                expect(yield* replica.query(oldTasks, { readFrom: "replica" })).toEqual([
                    { id: "A", priority: "verified:3" },
                ]);
                expect(yield* replica.query(oldTasks, { readFrom: "local" })).toEqual([
                    { id: "A", priority: "verified:3" },
                ]);
            }).pipe(Effect.provide(device));
        }),
    15000
);

const ir = s.ontology({
    id: "notes",
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), text: s.string() } }),
    },
    actionTypes: ({ objectReference }) => ({
        create: s.actionType({ parameters: { id: s.string(), text: s.string() }, returnType: s.string() }),
        remove: s.actionType({ parameters: { note: objectReference("Note") } }),
    }),
});
const query = queryBuilder<typeof ir.Type>().from({ n: "Note" });
const make = (text: string) =>
    buildModule({
        ontology: ir,
        actionTypes: {
            create: { javascript: text },
            remove: {
                javascript:
                    'export function remove({note}){return {edits:[{kind:"delete",objectType:"Note",key:note}]}}',
            },
        },
    });
const normal = make(
    'export const create=({id,text})=>({edits:[{kind:"create",objectType:"Note",value:{id,text}}],result:id})'
);
const apply = { name: "create", parameters: { id: "a", text: "data" }, id: "first" };
it.effect("a snapshot action only receives the current ontology's query methods", () =>
    Effect.gen(function* () {
        const runtime = yield* server();
        const inspector = make(`export function create(_, ctx) {
            const fields = [...Object.keys(ctx), ...Object.keys(ctx.effect).map(k => "effect." + k)];
            return {edits:[],result:fields.sort().join(",")};
        }`);
        const installed = yield* deploy(inspector, { loadJavaScript: loadTrustedJavaScript }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const result = yield* (yield* installed.open).applyAction(apply);
        expect(result.result).toBe("effect,effect.query,env,parentObject,query,session,user");
    })
);

it.effect("private handlers use the action receipt and insert-only create, including on retries", () =>
    Effect.gen(function* () {
        const runtime = yield* server();
        const installed = yield* deploy(normal, { loadJavaScript: loadTrustedJavaScript }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const backend = yield* installed.open;
        const first = yield* backend.applyAction(apply);
        expect(yield* backend.applyAction(apply)).toEqual(first);
        expect(first.result).toBe("a");
        expect(
            (yield* Effect.result(
                backend.applyAction({
                    ...apply,
                    id: "second",
                    parameters: { ...apply.parameters, text: "overwrite" },
                })
            ))._tag
        ).toBe("Failure");
        const rows = () => backend.storage.read((tx) => tx.get("Note", "a"));
        expect(yield* rows()).toEqual({ id: "a", text: "data" });
        yield* backend.applyAction({ name: "remove", id: "last", parameters: { note: "a" } });
        expect(yield* rows()).toBeUndefined();
    })
);

it.effect("a bad second edit rolls back the entire action and records no success", () =>
    Effect.gen(function* () {
        const bad = make(
            'export const create=({id,text})=>({edits:[{kind:"create",objectType:"Note",value:{id,text}}, {kind:"update",objectType:"Note",key:id,changes:{id:"other"}}],result:id})'
        );
        const runtime = yield* server();
        const installed = yield* deploy(bad, { loadJavaScript: loadTrustedJavaScript }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const backend = yield* installed.open;
        for (let i = 0; i < 2; i++) {
            expect(yield* Effect.result(backend.applyAction(apply))).toMatchObject({
                _tag: "Failure",
                failure: { kind: "InvalidResponse" },
            });
            expect(yield* backend.storage.read((tx) => tx.get("Note", "a"))).toBeUndefined();
        }
    })
);

test("action identities cover artifacts, exports and handler names", async () => {
    const other = make("export const create=()=>null");
    expect(normal.id).not.toBe(other.id);
    expect(normal.manifest.revision).toBe(other.manifest.revision);
    expect(() => buildModule({ ontology: ir, actionTypes: { absent: editHandler } })).toThrow(
        "Unknown or invalid action"
    );
    expect(() =>
        decodeRelease(encodeRelease(normal).replace("export const create=", "export const bogus="))
    ).toThrow();
    await expect(Effect.runPromise(resolveRelease(normal))).rejects.toThrow("loader");
    await expect(
        Effect.runPromise(
            resolveRelease(make("export const missing=()=>0"), { loadJavaScript: loadTrustedJavaScript })
        )
    ).rejects.toThrow("Missing JavaScript export");
});

test("typed actions receive a read-only local view and return typed object edits", () => {
    const app = implementOntology(ir, {
        actionTypes: {
            create: async ({ id, text }, ctx) => {
                expectTypeOf(text).toEqualTypeOf<string>();
                const notes = await ctx.query(query);
                expectTypeOf(notes).toEqualTypeOf<{ id: string; text: string }[]>();
                // @ts-expect-error a transaction cannot perform egress
                ctx.egress.open({});
                return { edits: [{ kind: "create", objectType: "Note", value: { id, text } }], result: id };
            },
        },
    });
    expect(typeof app.actionTypes.create).toBe("function");
});

it.effect("a private implementation cannot invent a child in its return value", () =>
    Effect.gen(function* () {
        const ref = s.ontologyReference(ir);
        const ontology = s.ontology({
            id: "directory",
            objectTypes: {},
            actionTypes: { find: s.actionType({ parameters: {}, returnType: ref }) },
        });
        const release = buildModule({
            ontology,
            actionTypes: {
                find: {
                    javascript:
                        'export const find=()=>({edits:[],result:{ontology:"notes",id:"somebody-else"}})',
                },
            },
        });
        const runtime = yield* server();
        const installed = yield* deploy(release, { loadJavaScript: loadTrustedJavaScript }).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const backend = yield* installed.open;
        expect(
            yield* Effect.result(backend.applyAction({ name: "find", id: "test", parameters: {} }))
        ).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Forbidden" },
        });
    })
);

test("a typed module rejects misspelled action names even alongside a valid action", () => {
    const create = { javascript: "export const create=()=>null" };
    // @ts-expect-error edits must implement a declared action
    implementOntology(ir, { actionTypes: { create, creat: create } });
});

it.effect("a prediction alone cannot implement a write at the authority", () =>
    Effect.gen(function* () {
        const runtime = yield* server();
        const installed = yield* deploy(buildModule(implementOntology(tasks))).pipe(
            Effect.provideService(Runtime, runtime)
        );
        const backend = yield* installed.open;
        yield* backend.applyAction({
            name: "create",
            id: "new",
            parameters: { id: "A", priority: "before" },
        });
        const failure = yield* Effect.flip(
            backend.applyAction({ name: "edit", id: "try", parameters: { task: "A", priority: "after" } })
        );
        expect(failure.kind).toBe("NotImplemented");
        const row = yield* backend.storage.read((tx) => tx.get("Task", "A"));
        expect(row).toMatchObject({ priority: "before" });
    })
);
