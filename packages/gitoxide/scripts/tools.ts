import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** This package's directory. Scripts run from it through `vp run`. */
export const packageDirectory = join(import.meta.dirname, "..");

export const packageJson = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8")) as {
    readonly name: string;
    readonly version: string;
    readonly napi: { readonly binaryName: string; readonly targets: ReadonlyArray<string> };
};

/** Run a command in this package, streaming its output. */
export const run = (command: string, args: ReadonlyArray<string>, options: ExecFileSyncOptions = {}) => {
    execFileSync(command, args, { cwd: packageDirectory, stdio: "inherit", ...options });
};

/** Run the napi-rs CLI from this package's dependencies. */
export const napi = (args: ReadonlyArray<string>) => {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@napi-rs/cli/package.json");
    const { bin } = require(manifest) as { bin: { napi: string } };
    run(process.execPath, [join(dirname(manifest), bin.napi), ...args]);
};

/** Whether `name@version` is on npm. */
export const isPublished = (name: string, version: string): boolean => {
    try {
        execFileSync("npm", ["view", `${name}@${version}`, "version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
};
