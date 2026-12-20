#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { makeGenerateCommand } from "@party-stack/ontology-spec/generate";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { generateCollections } from "./generate.js";

// Forward the complete invocation, including --local, --cwd and --no-install.
// pnpm loads the dependency-free patch package before it installs this adapter.
// Its CLI owns the flags, verification and exact-version patch mappings.
const subcommand = process.argv[2];
if (subcommand === "setup" || subcommand === "check") {
    const installer = new URL(import.meta.resolve("@party-stack/dependency-patches/package.json"));
    const { bin } = JSON.parse(readFileSync(installer, "utf8")) as { bin: Record<string, string> };
    await import(new URL(bin["dependency-patches"]!, installer).href);
} else {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string;
    };
    Command.make("ontology-tanstack-db").pipe(
        Command.withDescription(
            "Generate TanStack DB collections. Use setup or check for the optional DB patches."
        ),
        Command.withExamples([
            {
                command: "ontology-tanstack-db setup --core-only",
                description: "Install the DB patch without React DB",
            },
            { command: "ontology-tanstack-db check", description: "Verify the installed patches" },
        ]),
        Command.withSubcommands([
            makeGenerateCommand({
                valuesImportPath: "@party-stack/ontology/values",
                liveFiles: (ir, options) => ({ "collections.ts": generateCollections(ir, options) }),
            }),
        ]),
        Command.run({ version }),
        Effect.provide(NodeServices.layer),
        NodeRuntime.runMain
    );
}
