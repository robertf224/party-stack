/**
 * Build the binding for one Rust target into artifacts/. When the target is this machine's,
 * also load the binary and open this repository, to catch a binary that builds but cannot load.
 *
 *     vp run @party-stack/gitoxide#build-target x86_64-unknown-linux-gnu
 */
import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { napi, packageDirectory, packageJson, run } from "./tools.ts";

const target = process.argv[2];
if (!target || !packageJson.napi.targets.includes(target)) {
    throw new Error(`Pass one of: ${packageJson.napi.targets.join(", ")}`);
}

const host = /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
run("rustup", ["target", "add", target]);
napi([
    "build",
    "--platform",
    "--release",
    "--target",
    target,
    // napi-rs's cross toolchain links against glibc 2.17, so the binary loads on older
    // distributions than the build machine.
    ...(target.endsWith("-linux-gnu") ? ["--use-napi-cross"] : []),
    "--output-dir",
    "artifacts",
    "--no-js",
    "--",
    "--locked",
]);

if (target === host) {
    const [binary] = globSync(`artifacts/${packageJson.napi.binaryName}.*.node`, { cwd: packageDirectory });
    const { discover } = createRequire(import.meta.url)(join(packageDirectory, binary!)) as {
        discover: (directory: string) => Promise<{ _tag?: string; message?: string; gitDir?: string }>;
    };
    const repo = await discover(packageDirectory);
    if (repo._tag === "GitFailure")
        throw new Error(`The built binding could not open this repository: ${repo.message}`);
    console.log(`Loaded ${binary} and opened ${repo.gitDir}`);
}
