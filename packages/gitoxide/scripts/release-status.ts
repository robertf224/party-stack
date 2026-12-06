/**
 * Whether the Publish workflow will publish this package's current version, so it must build
 * every platform first. Changesets publishes a version that is not on npm yet, once no changesets
 * are pending. Prints `publish=true` or `publish=false`, and appends it to the file given as the
 * first argument, such as GitHub's step output file.
 *
 *     vp run @party-stack/gitoxide#release-status "$GITHUB_OUTPUT"
 */
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPublished, packageDirectory, packageJson } from "./tools.ts";

const changesets = readdirSync(join(packageDirectory, "../../.changeset")).filter(
    (file) => file.endsWith(".md") && file !== "README.md"
);
const publish = changesets.length === 0 && !isPublished(packageJson.name, packageJson.version);
const line = `publish=${publish}`;
console.log(line);
const output = process.argv[2];
if (output) appendFileSync(output, `${line}\n`);
