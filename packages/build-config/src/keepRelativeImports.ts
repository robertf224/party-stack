import path from "node:path";
import type { Rolldown } from "vite-plus";

/** An import between a library's own modules, such as `./Urls.js`. Other relative imports, such as CSS, are still built. */
const relativeModuleImport = /^\.\.?\/[^?]*\.js$/;

/**
 * Leave imports between a library's own modules as written, as `tsc` emits them, and fail the
 * build when one names a file it doesn't emit.
 *
 * Unbundled, every module is already its own file, but Rolldown rewrites `export * as X` into an
 * object assembled at runtime (`__exportAll`), and bundlers keep every export of X once any is
 * used. Rolldown has no option to keep it as written yet
 * (https://github.com/rolldown/rolldown/issues/7874). Left as written, X is a real module
 * namespace that bundlers tree-shake by member, as Effect's are.
 *
 * Only for unbundled ESM builds: a bundled build or a CommonJS one (whose files end in `.cjs`)
 * leaves its imports pointing at files it doesn't emit, and fails here.
 */
export function keepRelativeImports(): Rolldown.Plugin {
    /** By importer and specifier: Rolldown can resolve one import more than once. */
    const imports = new Map<
        string,
        { readonly importer: string; readonly source: string; readonly target: string }
    >();
    return {
        name: "party-stack:keep-relative-imports",
        buildStart() {
            imports.clear();
        },
        resolveId(source, importer) {
            if (importer === undefined || !relativeModuleImport.test(source)) return null;
            const target = path.resolve(path.dirname(importer), source);
            imports.set(`${importer}\0${source}`, { importer, source, target });
            // An absolute external is written relative to the importing file again.
            return { id: target, external: true };
        },
        generateBundle(_options, bundle) {
            const emitted = new Set<string>();
            for (const output of Object.values(bundle)) {
                const module = output.type === "chunk" ? output.facadeModuleId : null;
                if (module) emitted.add(path.join(path.dirname(module), path.basename(output.fileName)));
            }
            const missing = [...imports.values()].filter(({ target }) => !emitted.has(target));
            if (missing.length > 0)
                this.error(
                    `These imports name files the build doesn't emit:\n${missing
                        .map(
                            ({ importer, source }) => `  ${path.relative(process.cwd(), importer)}: ${source}`
                        )
                        .join(
                            "\n"
                        )}\nOnly unbundled ESM builds keep relative imports; remove this plugin from others.`
                );
        },
    };
}
