import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** The oxfmt options the generator sets. */
interface FormatOptions {
    readonly printWidth: number;
    readonly tabWidth: number;
    readonly singleQuote: boolean;
    readonly semi: boolean;
    readonly trailingComma: "es5";
    readonly sortImports: false;
}

// Generator-owned style: consumer configuration must not change generated output.
const options: FormatOptions = {
    printWidth: 110,
    tabWidth: 4,
    singleQuote: false,
    semi: true,
    trailingComma: "es5",
    sortImports: false,
};

const header = "// Auto-generated file - do not edit manually\n\n";

/** oxfmt's programmatic `format()`. */
export type Formatter = (
    filePath: string,
    code: string,
    options: FormatOptions
) => Promise<{ code: string; errors: ReadonlyArray<{ message: string }> }>;

/** The ESM entry `subpath` of `pkg` as installed for `directory`, or undefined when it isn't. */
async function importFrom(directory: string, pkg: string, subpath: string): Promise<unknown> {
    const require = createRequire(join(directory, "package.json"));
    let manifestPath: string;
    try {
        manifestPath = require.resolve(`${pkg}/package.json`);
    } catch {
        return undefined;
    }
    // These entries are import-only, so resolve them through the manifest rather than require.
    const exported: unknown = JSON.parse(readFileSync(manifestPath, "utf8")).exports?.[subpath];
    const entry =
        typeof exported === "string"
            ? exported
            : exported && typeof exported === "object"
              ? ((exported as Record<string, unknown>).import ??
                (exported as Record<string, unknown>).default)
              : undefined;
    if (typeof entry !== "string") return undefined;
    return import(pathToFileURL(join(dirname(manifestPath), entry)).href);
}

/**
 * The formatter of the project that `directory` is in: oxfmt, through the project's Vite+
 * (`vite-plus/fmt`). The generator brings no formatter of its own, so a formatter's peers never
 * reach the packages that depend on it. Undefined when the project has no Vite+.
 */
export async function projectFormatter(directory: string): Promise<Formatter | undefined> {
    const module = await importFrom(directory, "vite-plus", "./fmt");
    return module && typeof module === "object" && "format" in module && typeof module.format === "function"
        ? (module.format as Formatter)
        : undefined;
}

const formatters = new Map<string, Promise<Formatter | undefined>>();

/** The formatter of the project a generated file lands in, looked up once per directory. */
function formatterFor(filePath: string): Promise<Formatter | undefined> {
    const directory = dirname(filePath);
    let formatter = formatters.get(directory);
    if (formatter === undefined) {
        formatter = projectFormatter(directory).then((format) => {
            if (format === undefined) {
                console.warn(`No Vite+ found for ${directory}, so generated files are written unformatted.`);
            }
            return format;
        });
        formatters.set(directory, formatter);
    }
    return formatter;
}

/**
 * Prefix generated code with its header and format it in the generator's own style, with the
 * formatter of the project it lands in. Pass `formatter` to choose one, or `false` for none.
 */
export async function formatGeneratedFile(
    filePath: string,
    content: string,
    {
        formatter,
        editable = false,
    }: { readonly formatter?: Formatter | false; readonly editable?: boolean } = {}
): Promise<string> {
    const prefix = editable ? "" : header;
    const format = formatter === false ? undefined : (formatter ?? (await formatterFor(filePath)));
    if (format === undefined) return `${prefix}${content}`;
    const result = await format(filePath, `${prefix}${content}`, options);
    if (result.errors.length > 0) {
        throw new Error(
            `Could not format generated file "${filePath}": ${result.errors.map((error) => error.message).join("; ")}`
        );
    }
    return result.code;
}
