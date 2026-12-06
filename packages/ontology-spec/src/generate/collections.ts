import type { OntologyIR } from "../ir/generated/types.js";
import type { GenerateLiveOpts } from "./live.js";

/** Descriptors resolve against the consuming view's DbClient, never a generated singleton. */
export function generateCollections(
    ir: OntologyIR,
    opts: Pick<GenerateLiveOpts, "ontologyRuntimeImportPath" | "ontologyTypesImportPath" | "ontologyTypeName">
): string {
    const keys = Object.fromEntries(ir.objectTypes.map((type) => [type.name, type.primaryKey]));
    const links: Record<
        string,
        Record<string, { objectType: string; source: string[]; target: string[] }>
    > = {};
    for (const link of ir.linkTypes) {
        if (!link.foreignKey) continue;
        (links[link.source.objectType] ??= {})[link.target.name] = {
            objectType: link.target.objectType,
            source: link.foreignKey.split("."),
            target: [keys[link.target.objectType]!],
        };
        (links[link.target.objectType] ??= {})[link.source.name] = {
            objectType: link.source.objectType,
            source: [keys[link.target.objectType]!],
            target: link.foreignKey.split("."),
        };
    }
    return `import { ontologyCollections } from ${JSON.stringify(opts.ontologyRuntimeImportPath)};
import type { ${opts.ontologyTypeName} } from ${JSON.stringify(opts.ontologyTypesImportPath)};

const linkDefinitions = ${JSON.stringify(links)} as const;
export const { objects, cachedObjects } = ontologyCollections<${opts.ontologyTypeName}, typeof linkDefinitions>(${JSON.stringify(keys)}, linkDefinitions);`;
}

/** The ontology's typed query builder: `query.from(...)`, or `query({ inputs })` to declare inputs. */
export function generateQuery(
    opts: Pick<GenerateLiveOpts, "ontologyRuntimeImportPath" | "ontologyTypesImportPath" | "ontologyTypeName">
): string {
    const runtime = opts.ontologyRuntimeImportPath;
    // The runtime's typed queries are its `query` entry point, next to its index.
    const queryImportPath = /(^|\/)index(\.js)?$/.test(runtime)
        ? runtime.replace(/index(\.js)?$/, (_, js: string | undefined) => `query${js ?? ""}`)
        : `${runtime}/query`;
    return `import { queryBuilder } from ${JSON.stringify(queryImportPath)};
import type { ${opts.ontologyTypeName} } from ${JSON.stringify(opts.ontologyTypesImportPath)};

/** Typed queries over the ontology: \`query.from({ ... })\`, or \`query({ inputs })\` to declare inputs. */
export const query = queryBuilder<${opts.ontologyTypeName}>();`;
}
