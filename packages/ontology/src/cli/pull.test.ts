import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendError } from "@party-stack/ontology-backend";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { schema as s } from "@party-stack/ontology-spec";
import { revisionOf } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { writePulledOntology, loadDefault } from "./pull.js";
import type { OntologyIR, OntologyPullConfig } from "../index.js";

const directories: string[] = [];
const empty: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};
afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const destination = async () => {
    const dir = await mkdtemp(join(tmpdir(), "native-pull-"));
    directories.push(dir);
    return join(dir, "ontology.ts");
};
const configuration = (cleanup: () => void): OntologyPullConfig => ({
    backend: Effect.acquireRelease(Effect.succeed(makeMetadataBackend(empty)), () => Effect.sync(cleanup)),
    objectTypeNames: [],
    actionTypeNames: [],
});

describe("native metadata CLI", () => {
    it("pulls and formats through the metadata backend without opening an installation or evaluating Vite config", async () => {
        const path = await destination();
        await writeFile(
            join(path, "..", "vite.config.ts"),
            'throw new Error("must not evaluate vite config")'
        );
        const closed = vi.fn();
        const config = configuration(closed);
        await writePulledOntology(config, path, { platform: Platform.layer(MemoryRuntime.layer) });
        expect(await readFile(path, "utf8")).toContain("export default");
        expect(closed).toHaveBeenCalledOnce();
    });
    it("writes IR with a type-only SDK import and independent TypeScript declarations", async () => {
        const path = await destination();
        await writePulledOntology(
            configuration(() => {}),
            path,
            {
                platform: Platform.layer(MemoryRuntime.layer),
            }
        );
        const output = await readFile(path, "utf8");
        expect(output).toContain('import type { OntologyIR, TypedOntology } from "@party-stack/ontology";');
        expect(output).not.toContain("@party-stack/ontology-spec");
        expect(output).not.toContain("defineOntology(");
        const declarations = await readFile(join(path, "../generated/types.ts"), "utf8");
        expect(declarations).toContain("objectTypes:");
        expect(declarations).not.toContain("Infer<");
    });
    it("closes backend acquisition when a transform fails", async () => {
        const path = await destination(),
            closed = vi.fn();
        const config = configuration(closed);
        const updated = {
            ...config,
            transform: () => {
                throw new Error("transform failed");
            },
        };
        await expect(
            writePulledOntology(updated, path, { platform: Platform.layer(MemoryRuntime.layer) })
        ).rejects.toThrow("transform failed");
        expect(closed).toHaveBeenCalledOnce();
    });
    it("releases backend resources when metadata loading fails", async () => {
        const path = await destination(),
            closed = vi.fn();
        const config = configuration(closed);
        const updated = {
            ...config,
            backend: config.backend.pipe(
                Effect.map((backend) => ({
                    ...backend,
                    execute: () =>
                        Effect.fail(
                            new BackendError({
                                operation: "metadata",
                                kind: "Unavailable",
                                retryable: false,
                                message: "load failed",
                            })
                        ),
                }))
            ),
        };
        await expect(
            writePulledOntology(updated, path, { platform: Platform.layer(MemoryRuntime.layer) })
        ).rejects.toThrow("load failed");
        expect(closed).toHaveBeenCalledOnce();
    });

    it("round trips typed IR, preserves provider IDs on request and omits them by default", async () => {
        const original = s.ontology({
            id: "example.tasks",
            objectTypes: {
                Task: s.objectType({
                    properties: {
                        id: s.string(),
                        title: { type: s.string(), id: "source-property" },
                    },
                    id: "source-object",
                    primaryKey: "id",
                    description: "Testing */ comments",
                }),
            },
            actionTypes: {
                edit: s.actionType({
                    parameters: { title: { type: s.string(), id: "source-parameter" } },
                    id: "source-action",
                }),
            },
        });
        const config = {
            backend: Effect.succeed(makeMetadataBackend(original)),
            objectTypeNames: ["Task"],
            actionTypeNames: ["edit"],
        };
        const context = { platform: Platform.layer(MemoryRuntime.layer) };
        const reduced = await destination();
        await writePulledOntology(config, reduced, context);
        expect(await readFile(reduced, "utf8")).not.toContain("source-");
        expect(await loadDefault(reduced)).toMatchObject({ id: "example.tasks" });
        const path = await destination();
        await writePulledOntology(config, path, context, { includeIds: true, namespace: "Tasks" });
        const source = await readFile(path, "utf8");
        expect(source).toContain("source-parameter");
        expect(source).toContain("TypedOntology<Models.TasksOntology,");
        const loaded = (await loadDefault(path)) as OntologyIR;
        expect(loaded).toEqual(original);
        expect(revisionOf(loaded).revision).toEqual(revisionOf(original).revision);
    });
});
