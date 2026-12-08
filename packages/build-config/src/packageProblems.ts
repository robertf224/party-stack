/** The package.json fields the checks read. Their values come from a file, so each is checked. */
export interface PackageManifest {
    readonly exports?: unknown;
    readonly main?: unknown;
    readonly module?: unknown;
    readonly sideEffects?: unknown;
}

const isSideEffects = (value: unknown): value is boolean | ReadonlyArray<string> =>
    typeof value === "boolean" ||
    (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"));

/**
 * What is wrong with a package's package.json. A package that can be imported declares
 * `sideEffects`, so bundlers can drop the modules an app imports but doesn't use: without it they
 * must assume importing any module runs code. `false` says no module does; a list names the files
 * that do, such as CSS or a polyfill; `true` says the package hasn't been checked.
 */
export function packageProblems(manifest: PackageManifest): Array<string> {
    const importable =
        manifest.exports !== undefined || manifest.main !== undefined || manifest.module !== undefined;
    if (!importable) return [];
    if (manifest.sideEffects === undefined) {
        return [
            'Declare "sideEffects": false if importing its modules only defines exports, or list the files whose import runs code, such as CSS or a polyfill.',
        ];
    }
    if (!isSideEffects(manifest.sideEffects)) {
        return ['"sideEffects" must be true, false, or a list of file patterns.'];
    }
    return [];
}
