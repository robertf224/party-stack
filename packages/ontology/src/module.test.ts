import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { make as makeNodeRuntime } from "@party-stack/node-runtime";
import {
    makeEditableMetadataBackend,
    loadDefinition,
    editableMetadataOntology,
} from "@party-stack/ontology-backend/meta";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { readModuleState } from "@party-stack/ontology-storage/module";
import {
    makeNetworkConnectivity,
    INTERNET,
    singleNetworkLink,
    RuntimePartition,
    Runtime,
    MemoryRuntime,
    Platform,
} from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect, FileSystem, Layer, Stream } from "effect";
import { expect, expectTypeOf } from "vite-plus/test";
import { original, first, revised, second, oldTasks, newTasks, preview } from "./examples/module.js";
import { makeOntologyReplica } from "./live/OntologyReplica.js";
import { loadTrustedJavaScript } from "./module-node.js";
import { deploy, buildModule, encodeRelease, decodeRelease, revisionGuard } from "./module.js";

const namespace = "task-service";
const server = () => makeTestRuntime(memoryRuntimeFixture("host", namespace));
const bindings = { loadJavaScript: loadTrustedJavaScript };

it.live(
    "a SQLite replica reopens offline and applies the deployed projection to data and queued intent",
    () =>
        Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const dataDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "ontology-deployment-" });
            const runtime = yield* makeNodeRuntime({ dataDirectory }).pipe(
                Effect.provideService(RuntimePartition, { owner: "host", namespace })
            );
            const connectivity = yield* makeNetworkConnectivity(true);
            const networkLinks = singleNetworkLink(connectivity, () => ({
                kind: "unknown",
                networks: [INTERNET],
            }));
            // The device layer lives outside each replica's scope. Closing it
            // first would close SQLite before the outbox and query finalizers run.
            const device = Platform.layer(
                Layer.effect(
                    Runtime,
                    makeNodeRuntime({ dataDirectory }).pipe(
                        Effect.map((runtime) => ({ ...runtime, networkLinks }))
                    )
                )
            );
            const active = yield* deploy(first, { expected: null }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            expect(active.id).toBe(first.id);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* active.open;
                    yield* backend.applyAction({
                        name: "create",
                        id: "seed",
                        parameters: { id: "a", priority: "002" },
                    });
                    const replica = yield* makeOntologyReplica({
                        ir: original,
                        backend: { ...backend, networks: ["internet"] },
                    });
                    expect(yield* replica.query(oldTasks, { readFrom: "replica" })).toEqual([
                        { id: "a", priority: "002" },
                    ]);
                    const values = yield* replica.query(preview);
                    expect(values).toEqual({ Task: [{ id: "a", priority: 2, pinned: false }] });
                    yield* connectivity.set(false);
                    const queued = replica.actions.edit.enqueue(
                        { task: "a", priority: "7" },
                        { visibility: "optimistic", idempotencyKey: "offline" }
                    );
                    expect(yield* replica.outbox.entries).toHaveLength(0);
                    expect(yield* queued).toBe("offline");
                    expect(yield* replica.query(oldTasks, { readFrom: "local" })).toEqual([
                        { id: "a", priority: "7" },
                    ]);
                    expect(yield* replica.outbox.entries).toHaveLength(1);
                })
            ).pipe(Effect.provide(device));
            const bundle = decodeRelease(encodeRelease(second), second.id);
            const deployment = yield* deploy(bundle, {
                ...bindings,
                expected: revisionGuard(active.state),
            }).pipe(Effect.provideService(Runtime, runtime));
            expect(deployment.changed).toBe(true);
            expect((yield* Effect.flip(active.open)).kind).toBe("SchemaMismatch");
            const backend = yield* deployment.open;
            yield* runtime.scheduler.start;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const replica = yield* makeOntologyReplica({
                        ir: revised,
                        backend: { ...backend, networks: ["internet"] },
                        onDefinitionChange: { migrate: bundle.manifest },
                    });
                    const pending = yield* replica.outbox.entries;
                    expect(pending).toMatchObject([
                        {
                            invocation: {
                                name: "edit",
                                id: "offline",
                                parameters: { task: "a", priority: 7 },
                            },
                        },
                    ]);
                    const data = yield* replica.query(newTasks, { readFrom: "local" });
                    expectTypeOf(data).toEqualTypeOf<{ id: string; priority: number; pinned: boolean }[]>();
                    expect(data).toEqual([{ id: "a", priority: 7, pinned: false }]);
                    expect(yield* replica.query(newTasks)).toEqual([{ id: "a", priority: 2, pinned: false }]);
                    yield* connectivity.set(true);
                    yield* replica.outbox.wait("offline");
                    expect(yield* replica.outbox.entries).toEqual([]);
                    expect(yield* replica.query(newTasks)).toEqual(data);
                    const label = yield* replica.functions.label({ priority: 7 });
                    expectTypeOf(label).toEqualTypeOf<string>();
                    expect(label).toBe("P7");
                    // @ts-expect-error the new function signature requires an integer
                    replica.functions.label({ priority: "7" });
                    // @ts-expect-error the migrated edit takes an integer too
                    replica.actions.edit({ task: "a", priority: "bad" });
                    expect(
                        (yield* Stream.runHead(replica.liveQuery(newTasks, { readFrom: "local" }))).pipe(
                            (v) => v._tag === "Some" && v.value
                        )
                    ).toEqual(data);
                })
            ).pipe(Effect.provide(device));
            expect(
                (yield* deploy(bundle, bindings).pipe(Effect.provideService(Runtime, runtime))).changed
            ).toBe(false);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const reopened = yield* makeOntologyReplica({
                        ir: revised,
                        backend: { ...backend, networks: ["internet"] },
                    });
                    expect(yield* reopened.outbox.entries).toEqual([]);
                    expect(yield* reopened.query(newTasks, { readFrom: "local" })).toEqual([
                        { id: "a", priority: 7, pinned: false },
                    ]);
                })
            ).pipe(Effect.provide(device));
        }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
    30_000
);

it.effect("resolves all imports and all artifact digests before any code or state changes", () =>
    Effect.gen(function* () {
        const runtime = yield* server();
        const ontology = s.ontology({
            functions: {
                a: s.functionSignature({ parameters: {}, returnType: s.string() }),
                b: s.functionSignature({ parameters: {}, returnType: s.string() }),
                find: s.functionSignature({ parameters: {}, returnType: s.integer() }),
            },
        });
        const source = 'export const a = () => "A", b = async () => "B";';
        const release = buildModule({
            ontology,
            functions: {
                a: { javascript: source },
                b: { javascript: source },
                find: { external: "host.find", version: "2" },
            },
        });
        let loads = 0;
        const loadJavaScript: typeof loadTrustedJavaScript = (item) => {
            loads++;
            return loadTrustedJavaScript(item);
        };
        const host = (version: string) => ({
            loadJavaScript,
            externalFunctions: { "host.find": { version, run: () => Effect.succeed(42) } },
        });
        const attempt = (value = release, version = "2") =>
            deploy(value, host(version)).pipe(Effect.provideService(Runtime, runtime));
        expect((yield* Effect.flip(attempt(release, "1"))).kind).toBe("InvalidConfiguration");
        expect((yield* Effect.flip(attempt({ ...release, artifacts: {} }))).kind).toBe(
            "InvalidConfiguration"
        );
        expect(loads).toBe(0);
        expect(yield* readModuleState(runtime.tables, namespace)).toBeUndefined();
        const current = yield* attempt();
        expect(loads).toBe(1);
        const backend = yield* current.open;
        expect(yield* backend.executeFunction("a", {})).toBe("A");
        expect(yield* backend.executeFunction("b", {})).toBe("B");
        expect(yield* backend.executeFunction("find", {})).toBe(42);
    })
);

it.effect("edits a draft using the typed replica and builds the result without deploying it", () =>
    Effect.gen(function* () {
        const runtime = yield* server();
        const backend = yield* makeEditableMetadataBackend({
            namespace: "draft",
            initial: original,
            authorize: () => Effect.succeed("editor"),
        }).pipe(Effect.provideService(Runtime, runtime));
        const draft = yield* makeOntologyReplica({ ir: editableMetadataOntology, backend });
        const info = queryBuilder<typeof editableMetadataOntology.Type>()
            .from({ d: "Ontology" })
            .select(({ d }) => ({ version: d.version, label: d.displayName }));
        const [before] = yield* draft.query(info);
        const update = yield* draft.actions.patchOntology(
            { expectedVersion: before!.version, displayName: "Tasks" },
            { idempotencyKey: "name" }
        );
        expectTypeOf(update.result.version).toEqualTypeOf<string>();
        expect(update.result.version).not.toBe(before!.version);
        expect(yield* draft.query(info)).toEqual([{ version: update.result.version, label: "Tasks" }]);
        const backed = buildModule({ ontology: yield* loadDefinition(backend) });
        expect(backed.manifest.ontology.displayName).toBe("Tasks");
        expect(yield* readModuleState(runtime.tables, namespace)).toBeUndefined();
        const clear = yield* draft.actions.patchOntology({
            expectedVersion: update.result.version,
            displayName: null,
        });
        expect(yield* draft.query(info)).toEqual([{ version: clear.result.version, label: undefined }]);
        // @ts-expect-error every edit requires the version of the draft the author read
        draft.actions.patchOntology({ description: "unsafe" });
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect(
    "rejects a failed code deployment and re-deploys an older compatible bundle without changing the schema",
    () =>
        Effect.gen(function* () {
            const runtime = yield* server();
            const ontology = s.ontology({
                functions: { name: s.functionSignature({ parameters: {}, returnType: s.string() }) },
            });
            const code = (javascript: string) =>
                buildModule({ ontology, functions: { name: { javascript } } });
            const v1 = code("export const name=()=>'one';"),
                v2 = code("export const name=()=>'two';");
            const install = (bundle: typeof v1, expected?: ReturnType<typeof revisionGuard>) =>
                deploy(bundle, { ...bindings, expected }).pipe(Effect.provideService(Runtime, runtime));
            expect((yield* Effect.flip(deploy(v1).pipe(Effect.provideService(Runtime, runtime)))).kind).toBe(
                "InvalidConfiguration"
            );
            const first = yield* install(v1);
            expect((yield* Effect.flip(install(code("export const missing = true;")))).kind).toBe(
                "InvalidConfiguration"
            );
            expect(yield* readModuleState(runtime.tables, namespace)).toEqual(first.state);
            const second = yield* install(v2, revisionGuard(first.state));
            expect(second.state.revision).toBe(first.state.revision);
            expect(second.state.release).not.toBe(first.state.release);
            expect((yield* Effect.flip(first.open)).kind).toBe("SchemaMismatch");
            const restored = yield* Effect.scoped(
                Effect.gen(function* () {
                    const owner = yield* second.open;
                    expect(yield* owner.executeFunction("name", {})).toBe("two");
                    expect((yield* Effect.flip(install(v1, revisionGuard(first.state)))).kind).toBe(
                        "SchemaMismatch"
                    );
                    const restored = yield* install(v1, revisionGuard(second.state));
                    expect((yield* Effect.flip(owner.executeFunction("name", {}))).kind).toBe(
                        "SchemaMismatch"
                    );
                    return restored;
                })
            );
            expect(restored.state.release).toBe(first.state.release);
            expect(restored.state.layout.generation).toBeGreaterThan(second.state.layout.generation);
            expect((yield* Effect.flip(first.open)).kind).toBe("SchemaMismatch");
            expect(yield* (yield* restored.open).executeFunction("name", {})).toBe("one");
        })
);
