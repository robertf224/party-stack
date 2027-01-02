import type { GenerateLiveOpts } from "./live.js";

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
