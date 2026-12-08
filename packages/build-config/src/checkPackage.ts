#!/usr/bin/env node
/** Checks the package.json in the current directory. The presets' `check` task runs it. */
import { readFile } from "node:fs/promises";
import { packageProblems, type PackageManifest } from "./packageProblems.js";

const manifest: unknown = JSON.parse(await readFile("package.json", "utf8"));
if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    console.error("package.json: expected an object.");
    process.exit(1);
}
const problems = packageProblems(manifest as PackageManifest);
for (const problem of problems) console.error(`package.json: ${problem}`);
if (problems.length > 0) process.exitCode = 1;
