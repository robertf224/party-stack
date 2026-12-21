import { it } from "@effect/vitest";
import { defineModule, patchOntology, validate } from "@party-stack/ontology-spec";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import { readModuleState } from "@party-stack/ontology-storage/module";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect } from "effect";
import { expect } from "vitest";
import {
    loadDefinition,
    makeMetadataBackend,
    makeModuleMetadataBackend,
    moduleMetadataOntology,
} from "./meta.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";

const { v1, contentAndPins } = notesUpgradeFixture;
const activate = (expectedVersion: unknown) => ({
    name: "activateModule",
    id: "install",
    parameters: { expectedVersion, targetRevision: "2" },
});

it.effect(
    "an authorized activation and deployment install the same release, recover a lost response and fence stale handles",
    () =>
        Effect.gen(function* () {
            expect(validate(moduleMetadataOntology)).toMatchObject({ kind: "ok" });
            // Author only the changed definitions. Review and stage the resulting
            // module before making it available for activation.
            const { objectTypes, actionTypes } = contentAndPins.ontology;
            const draft = patchOntology(v1.ontology, {
                objectTypes: { update: objectTypes },
                actionTypes: { update: actionTypes.slice(0, 2), create: [actionTypes[2]!] },
            });
            expect(draft).toEqual(contentAndPins.ontology);
            const staged = defineModule({ ...contentAndPins, ontology: draft });
            const options = { namespace: "patch", tables: yield* memory() };
            const initial = yield* ownedFixture({ ...options, module: v1 });
            yield* initial.applyAction({
                name: "create",
                id: "create",
                parameters: { id: "a", body: "hello" },
            });
            let scope = "one";
            const open = () =>
                makeModuleMetadataBackend({
                    ...options,
                    releases: [v1, staged],
                    authorize: () => Effect.succeed(scope),
                });
            const meta = open();
            const module = objectSubset("Module");
            const active = (yield* meta.query(module)).rows[0]!.value;
            const request = activate(active.version);
            expect(active).toEqual({
                id: "active",
                version: expect.any(String),
                revision: "1",
            });
            const check = meta.check!({ select: [] })!;
            expect(yield* check.version).toBe(active.version);
            const patch = yield* meta.applyAction(request);
            expect(patch).toEqual({
                operationId: "install",
                outcome: "committed",
                result: { revision: "2", version: expect.any(String) },
            });
            const after = yield* check.version;
            expect(after).not.toBe(active.version);
            expect(patch.result).toEqual({ revision: "2", version: after });
            expect(yield* open().applyAction(request)).toEqual(patch);
            expect(
                (yield* Effect.flip(
                    meta.applyAction({
                        ...request,
                        parameters: { ...request.parameters, expectedVersion: after },
                    })
                )).kind
            ).toBe("Conflict");
            scope = "two";
            expect((yield* Effect.flip(meta.applyAction(request))).kind).toBe("Conflict");
            scope = "";
            expect((yield* Effect.flip(meta.applyAction(request))).kind).toBe("Forbidden");
            expect((yield* Effect.flip(meta.query(module))).kind).toBe("Forbidden");
            scope = "one";
            const definition = yield* loadDefinition(meta);
            expect(definition.objectTypes[0]?.properties.map((p) => p.name)).toEqual([
                "id",
                "content",
                "pinned",
            ]);
            expect(definition.actionTypes.find((a) => a.name === "edit")?.parameters[1]?.id).toBe(
                "edit-text"
            );
            expect((yield* Effect.flip(initial.query(objectSubset("Note")))).kind).toBe("SchemaMismatch");
            const current = yield* ownedFixture({ ...options, module: contentAndPins });
            expect(current.installation?.changed).toBe(false);
            expect((yield* current.query(objectSubset("Note"))).rows[0]?.value).toEqual({
                id: "a",
                content: "hello",
                pinned: false,
            });
        })
);

it.effect(
    "activations cannot install new code or an unstaged definition, or add write access to ordinary metadata",
    () =>
        Effect.gen(function* () {
            const options = { namespace: "code", tables: yield* memory() };
            const initial = yield* ownedFixture({ ...options, module: v1 });
            const meta = makeModuleMetadataBackend({
                ...options,
                releases: [v1, { ...contentAndPins, implementation: { id: "new" } }],
                authorize: () => Effect.succeed("admin"),
            });
            const request = activate(yield* meta.check!({ select: [] })!.version);
            expect((yield* Effect.flip(meta.applyAction(request))).kind).toBe("InvalidRequest");
            expect(
                (yield* Effect.flip(
                    meta.applyAction({
                        ...request,
                        parameters: { ...request.parameters, targetRevision: "unknown" },
                    })
                )).kind
            ).toBe("NotFound");
            expect(
                (yield* Effect.flip(
                    meta.applyAction({
                        ...request,
                        parameters: { ...request.parameters, module: contentAndPins },
                    })
                )).kind
            ).toBe("InvalidRequest");
            expect((yield* Effect.flip(makeMetadataBackend(v1.ontology).applyAction(request))).kind).toBe(
                "NotImplemented"
            );
            expect(yield* readModuleState(options.tables, options.namespace)).toEqual(
                initial.installation?.state
            );
        })
);

it.effect("an index-only deployment fences a reviewed edit without changing its contract revision", () =>
    Effect.gen(function* () {
        const options = { tables: yield* memory(), namespace: "same-contract" };
        const before = yield* ownedFixture({ ...options, module: v1 });
        const open = (first: typeof v1) =>
            makeModuleMetadataBackend({
                ...options,
                releases: [first, contentAndPins],
                authorize: () => Effect.succeed("operator"),
            });
        const module = objectSubset("Module");
        const original = (yield* open(v1).query(module)).rows[0]!.value;
        const indexed = {
            ...v1,
            indexes: [{ name: "text", kind: "ordered" as const, properties: ["body"], objectType: "Note" }],
        };
        yield* ownedFixture({
            ...options,
            module: indexed,
            expected: { revision: v1.revision, generation: before.installation!.state.layout.generation },
        });
        const current = open(indexed);
        const next = (yield* current.query(module)).rows[0]!.value;
        expect(next.revision).toBe(original.revision);
        expect(next.version).not.toBe(original.version);
        expect((yield* Effect.flip(current.applyAction(activate(true)))).kind).toBe("InvalidRequest");
        expect((yield* Effect.flip(current.applyAction(activate(original.version)))).kind).toBe("Conflict");
        const changed = yield* current.applyAction({ ...activate(next.version), id: "reviewed-again" });
        expect(changed.result).toMatchObject({ revision: "2" });
    })
);

it.effect(
    "a staged change cannot strand an existing native log, and a failed binding leaves no receipt",
    () =>
        Effect.gen(function* () {
            const setup = { tables: yield* memory(), namespace: "native" };
            const log = { id: "log", tag: () => Effect.void, read: () => Effect.succeed([]) };
            const initial = yield* ownedFixture({
                ...setup,
                module: v1,
                store: { capture: () => Effect.succeed(log) },
            });
            const releases = [v1, contentAndPins];
            const admin = { ...setup, releases, authorize: () => Effect.succeed("admin") };
            const missing = makeModuleMetadataBackend(admin);
            const request = activate(yield* missing.check!({ select: [] })!.version);
            expect((yield* Effect.flip(missing.applyAction(request))).kind).toBe("InvalidConfiguration");
            const open = (id: string) =>
                makeModuleMetadataBackend({
                    ...admin,
                    store: { capture: () => Effect.succeed({ ...log, id }) },
                });
            expect((yield* Effect.flip(open("different").applyAction(request))).kind).toBe(
                "InvalidConfiguration"
            );
            expect(yield* readModuleState(setup.tables, setup.namespace)).toEqual(
                initial.installation?.state
            );
            const receipt = yield* open("log").applyAction(request);
            expect(receipt.result).toMatchObject({ revision: "2" });
            expect(yield* missing.applyAction(request)).toEqual(receipt);
            const current = yield* ownedFixture({
                ...setup,
                module: contentAndPins,
                store: { capture: () => Effect.succeed(log) },
            });
            expect(current.installation?.changed).toBe(false);
        })
);
