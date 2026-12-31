import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import nextEnv from "@next/env";
import { pull } from "@party-stack/ontology-backend/meta";
import {
    generateOntology,
    generateTypes,
    packageNamespace,
    formatGeneratedFile,
} from "@party-stack/ontology-spec/generate";
import { Effect, Predicate } from "effect";
import { createJiti } from "jiti";
import type { OntologyPullContext, OntologyPullConfig, OntologyTarget } from "../OntologyPullConfig.js";

const { loadEnvConfig } = nextEnv;

export const ONTOLOGY_PULL_CONFIG_PATH = "src/ontology/config.ts";
export const ONTOLOGY_IR_PATH = "src/ontology/ontology.ts";
/** Consumers depend on `@party-stack/ontology`, which re-exports the IR types from the spec package. */
export const ONTOLOGY_IMPORT_PATH = "@party-stack/ontology";

export async function loadDefault(path: string): Promise<unknown> {
    const module = await createJiti(import.meta.url).import<{ default?: unknown }>(resolve(path));
    if (module.default === undefined) throw new Error("Expected a default export from " + path);
    return module.default;
}

function isOntologyPullConfig(value: unknown): value is OntologyPullConfig {
    return (
        Predicate.isObject(value) &&
        Effect.isEffect(value.backend) &&
        (value.transform === undefined || typeof value.transform === "function") &&
        [value.objectTypeNames, value.actionTypeNames, value.functionNames].every(
            (list) =>
                list === undefined ||
                (Array.isArray(list) && list.every((entry) => typeof entry === "string"))
        )
    );
}

export function discoverOntologyPullConfigPath(cwd: string): string | null {
    const configPath = resolve(cwd, ONTOLOGY_PULL_CONFIG_PATH);
    return existsSync(configPath) ? configPath : null;
}

export async function loadTarget(configPath: string, target: string): Promise<OntologyTarget> {
    loadEnvConfig(resolve(dirname(configPath), "../.."));
    const config = await loadDefault(configPath);
    // Existing pull-only projects continue to expose a single default target.
    if (target === "default" && isOntologyPullConfig(config)) return { pull: config };
    if (
        !Predicate.isObject(config) ||
        !Predicate.isObject(config.targets) ||
        !Object.hasOwn(config.targets, target)
    )
        throw new Error("Unknown ontology target " + target + " in " + configPath);
    const value = config.targets[target];
    if (
        !Predicate.isObject(value) ||
        (value.pull !== undefined && !isOntologyPullConfig(value.pull)) ||
        (value.review !== undefined && typeof value.review !== "function") ||
        (value.deploy !== undefined && typeof value.deploy !== "function")
    )
        throw new Error("Invalid ontology target " + target + " in " + configPath);
    return value as OntologyTarget;
}

export async function writePulledOntology(
    config: OntologyPullConfig,
    outPath: string,
    context: OntologyPullContext,
    {
        namespace = packageNamespace(process.cwd()),
        includeIds = false,
    }: { namespace?: string; includeIds?: boolean } = {}
): Promise<void> {
    const { ontology, omitted } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* config.backend;
                return yield* pull(backend, {
                    includeOmitted: true,
                    objectTypeNames: config.objectTypeNames,
                    actionTypeNames: config.actionTypeNames,
                    functionNames: config.functionNames ?? [],
                    transform: config.transform,
                });
            })
        ).pipe(Effect.provide(context.platform))
    );
    for (const entry of omitted) {
        const target = entry.parameter ? `${entry.name}.${entry.parameter} default` : entry.name;
        const reasons = entry.issues.map((issue) => issue.message).join(" ");
        console.warn(`Omitted ${target} (${entry.section}): ${reasons}`);
    }
    const outputTypeName = namespace.endsWith("Ontology") ? namespace : namespace + "Ontology";
    const output = generateOntology(ontology, {
        ontologyImportPath: ONTOLOGY_IMPORT_PATH,
        includeIds,
        declarations: { path: "./generated/types.js", typeName: outputTypeName },
    });

    const typePath = resolve(dirname(outPath), "generated/types.ts");
    const types = generateTypes(ontology, {
        outputTypeName,
        valuesImportPath: ONTOLOGY_IMPORT_PATH + "/values",
    });
    const [formatted, declarations] = await Promise.all([
        formatGeneratedFile(outPath, output),
        formatGeneratedFile(typePath, types),
    ]);
    mkdirSync(dirname(typePath), { recursive: true });
    writeFileSync(outPath, formatted, "utf-8");
    writeFileSync(typePath, declarations, "utf-8");
}
