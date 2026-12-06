/**
 * Publish one npm package per platform from the binaries in artifacts/, then point this
 * package's optionalDependencies at them. Run it before Changesets publishes this package.
 * Versions already on npm are skipped, so a failed release can be retried. Needs NPM_TOKEN.
 * `--dry-run` packs and checks everything without publishing.
 *
 *     vp run @party-stack/gitoxide#publish-platforms [--dry-run]
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPublished, napi, packageDirectory, run } from "./tools.ts";

const dryRun = process.argv.includes("--dry-run");
const token = process.env.NPM_TOKEN;
if (!token && !dryRun) throw new Error("NPM_TOKEN is not set.");

napi(["create-npm-dirs"]);
// Fails unless every target in package.json has a binary.
napi(["artifacts", "--output-dir", "artifacts"]);
// Adds optionalDependencies on the platform packages to package.json, for Changesets to publish.
napi(["pre-publish", "--tag-style", "npm", "--skip-optional-publish", "--root-publisher", "pnpm"]);

const userconfig = join(mkdtempSync(join(tmpdir(), "npm-")), ".npmrc");
writeFileSync(userconfig, token ? `//registry.npmjs.org/:_authToken=${token}\n` : "");
for (const platform of readdirSync(join(packageDirectory, "npm"))) {
    const directory = join(packageDirectory, "npm", platform);
    const { name, version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name: string;
        version: string;
    };
    if (isPublished(name, version)) {
        console.log(`${name}@${version} is already published`);
    } else {
        run(
            "npm",
            ["publish", "--access", "public", "--userconfig", userconfig, ...(dryRun ? ["--dry-run"] : [])],
            {
                cwd: directory,
            }
        );
    }
}
