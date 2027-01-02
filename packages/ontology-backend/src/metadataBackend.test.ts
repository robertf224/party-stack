import { it } from "@effect/vitest";
import { inputPath, validate } from "@party-stack/ontology-spec";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import { buildModule, readModuleState, revisionGuard } from "@party-stack/ontology-storage/module";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect, Exit } from "effect";
import { expect } from "vitest";
import {
    editableMetadataOntology,
    loadDefinition,
    makeEditableMetadataBackend,
    makeMetadataBackend,
} from "./meta.js";
import { readObjects } from "./query.js";
import { objectSubset } from "./subset.js";
import { deployFixture, ownedFixture } from "./testing.js";

const { v1, contentAndPins } = notesUpgradeFixture;
const { objectTypes, actionTypes } = contentAndPins.ontology;
const edit = (expectedVersion: unknown) => ({
    id: "edit",
    name: "patchOntology",
    parameters: {
        expectedVersion,
        objectTypes: { update: objectTypes },
        actionTypes: { update: actionTypes.slice(0, 2), create: [actionTypes[2]!] },
    },
});
const draft = Effect.fnUntraced(function* (initial = v1.ontology) {
    const runtime = yield* makeTestRuntime(memoryRuntimeFixture("admin", "editor"));
    let principal = "one";
    const open = makeEditableMetadataBackend({
        initial,
        namespace: "draft",
        authorize: () => Effect.succeed(principal),
    }).pipe(Effect.provideService(Runtime, runtime));
    return {
        open,
        as: (scope: string) => {
            principal = scope;
        },
        tables: runtime.tables,
    };
});

it.effect("a draft retains its ontology identity through edits, restart and metadata pull", () =>
    Effect.gen(function* () {
        const id = "example.notes";
        const { open } = yield* draft({ ...v1.ontology, id });
        yield* Effect.scoped(
            Effect.gen(function* () {
                const meta = yield* open;
                const version = yield* meta.check!({ select: [] })!.version;
                yield* meta.applyAction(edit(version));
            })
        );
        expect(yield* loadDefinition(yield* open)).toEqual({ ...contentAndPins.ontology, id });
    })
);

it.effect(
    "a patch edits meta rows in one ordinary commit, recovers a retry and leaves the running ontology alone",
    () =>
        Effect.gen(function* () {
            expect(validate(editableMetadataOntology)).toMatchObject({ kind: "ok" });
            const { open, as, tables } = yield* draft();
            const instance = { namespace: "serving", tables };
            const owner = yield* ownedFixture({ ...instance, module: v1 });
            yield* owner.applyAction({ name: "create", id: "seed", parameters: { id: "a", body: "hello" } });
            const requestAndReceipt = yield* Effect.scoped(
                Effect.gen(function* () {
                    const meta = yield* open;
                    const version = yield* meta.check!({ select: [] })!.version;
                    expect((yield* readObjects(meta, objectSubset("Ontology"))).rows[0]?.value.version).toBe(
                        version
                    );
                    const request = edit(version);
                    const receipt = yield* meta.applyAction(request);
                    expect(receipt).toMatchObject({
                        operationId: "edit",
                        outcome: "committed",
                        result: { version: expect.any(String) },
                    });
                    const changed = yield* meta.check!({ select: [] })!.version;
                    expect(changed).not.toBe(version);
                    expect(receipt.result).toEqual({ version: changed });
                    const page = yield* meta.changes!.pull({});
                    const batch = page.commits.at(-1)!;
                    expect(new Set(batch.changes.map((c) => c.objectType))).toEqual(
                        new Set(["Ontology", "ActionType", "ObjectType"])
                    );
                    return { request, receipt };
                })
            );
            const { request, receipt } = requestAndReceipt;
            const meta = yield* open;
            expect(yield* meta.applyAction(request)).toEqual(receipt);
            const definition = yield* loadDefinition(meta);
            expect(definition).toEqual(contentAndPins.ontology);
            expect((yield* readObjects(owner, objectSubset("Note"))).rows[0]?.value).toEqual({
                id: "a",
                body: "hello",
            });
            expect((yield* readModuleState(tables, instance.namespace))!.revision).toBe("1");
            expect((yield* Effect.flip(meta.applyAction({ ...request, id: "other" }))).kind).toBe("Conflict");
            expect(
                (yield* Effect.flip(
                    meta.applyAction({
                        ...request,
                        parameters: { ...request.parameters, displayName: "other" },
                    })
                )).kind
            ).toBe("Conflict");
            as("two");
            expect((yield* Effect.flip(meta.applyAction(request))).kind).toBe("Conflict");
            as("");
            expect((yield* Effect.flip(meta.applyAction(request))).kind).toBe("Forbidden");
            expect((yield* Effect.flip(readObjects(meta, objectSubset("Ontology")))).kind).toBe("Forbidden");
            expect((yield* Effect.flip(meta.changes!.pull({}))).kind).toBe("Forbidden");
            expect((yield* Effect.flip(meta.check!({ select: [] })!.version)).kind).toBe("Forbidden");
            const release = buildModule({ ...contentAndPins, ontology: definition });
            const deployment = yield* deployFixture(release, {
                ...instance,
                expected: revisionGuard(owner.installation!.state),
            });
            expect((yield* Effect.flip(readObjects(owner, objectSubset("Note")))).kind).toBe(
                "SchemaMismatch"
            );
            const current = yield* deployment.open;
            expect((yield* readObjects(current, objectSubset("Note"))).rows[0]?.value).toEqual({
                id: "a",
                content: "hello",
                pinned: false,
            });
        })
);

it.effect(
    "invalid edits have no receipt or changes, static metadata refuses edits, and a patch cannot install code",
    () =>
        Effect.gen(function* () {
            const { open } = yield* draft();
            const meta = yield* open;
            const version = yield* meta.check!({ select: [] })!.version;
            const request = edit(version);
            for (const parameters of [
                { ...request.parameters, id: "somewhere.else" },
                { ...request.parameters, implementation: { id: "x" } },
                { ...request.parameters, expectedVersion: true },
                { expectedVersion: version, objectTypes: { remove: ["Note"] } },
                { expectedVersion: version, objectTypes: null },
                { expectedVersion: version, actionTypes: { update: [{ ...actionTypes[0], badKey: "x" }] } },
            ]) {
                expect((yield* Effect.flip(meta.applyAction({ ...request, parameters }))).kind).toBe(
                    "ValidationFailed"
                );
            }
            expect((yield* Effect.flip(meta.applyAction({ ...request, name: "deploy" }))).kind).toBe(
                "InvalidRequest"
            );
            expect((yield* Effect.flip(makeMetadataBackend(v1.ontology).applyAction(request))).kind).toBe(
                "NotImplemented"
            );
            expect(yield* meta.check!({ select: [] })!.version).toBe(version);
            expect(yield* loadDefinition(meta)).toEqual(v1.ontology);
            expect((yield* meta.applyAction(request)).outcome).toBe("committed");
        })
);

it.effect("only one writer wins at a version and a stale deployment cannot replace a newer index", () =>
    Effect.gen(function* () {
        const { open, tables } = yield* draft();
        const meta = yield* open;
        const version = yield* meta.check!({ select: [] })!.version;
        const outcomes = yield* Effect.forEach(
            ["A", "B"],
            (name) =>
                Effect.exit(
                    meta.applyAction({
                        id: name,
                        name: "patchOntology",
                        parameters: { expectedVersion: version, description: name },
                    })
                ),
            { concurrency: "unbounded" }
        );
        expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
        const next = yield* meta.check!({ select: [] })!.version;
        yield* meta.applyAction({
            name: "patchOntology",
            id: "clear",
            parameters: { expectedVersion: next, description: null },
        });
        expect((yield* loadDefinition(meta)).description).toBeUndefined();
        const setup = { namespace: "installed", tables };
        const active = yield* deployFixture(buildModule(v1), setup);
        const indexed = yield* deployFixture(
            buildModule({
                ...v1,
                indexes: [
                    { name: "text", kind: "ordered", expressions: [inputPath("body")], objectType: "Note" },
                ],
            }),
            setup
        );
        expect(indexed.state.revision).toBe(active.state.revision);
        expect(indexed.id).not.toBe(active.id);
        const stale = deployFixture(buildModule(contentAndPins), {
            ...setup,
            expected: revisionGuard(active.state),
        });
        expect((yield* Effect.flip(stale)).kind).toBe("SchemaMismatch");
        expect(yield* readModuleState(tables, setup.namespace)).toEqual(indexed.state);
    })
);

it.effect("a deployment cannot strand a native journal or commit a partial upgrade", () =>
    Effect.gen(function* () {
        const setup = { tables: yield* memory(), namespace: "native" };
        const log = { id: "log", tag: () => Effect.void, read: () => Effect.succeed([]) };
        const store = { capture: () => Effect.succeed(log) };
        const initial = yield* ownedFixture({ ...setup, module: v1, store });
        const release = buildModule(contentAndPins);
        expect((yield* Effect.flip(deployFixture(release, setup))).kind).toBe("InvalidConfiguration");
        expect(
            (yield* Effect.flip(
                deployFixture(release, {
                    ...setup,
                    store: { capture: () => Effect.succeed({ ...log, id: "other" }) },
                })
            )).kind
        ).toBe("InvalidConfiguration");
        expect(yield* readModuleState(setup.tables, setup.namespace)).toEqual(initial.installation!.state);
        expect((yield* deployFixture(release, { ...setup, store })).changed).toBe(true);
        expect((yield* deployFixture(release, { ...setup, store })).changed).toBe(false);
    })
);
