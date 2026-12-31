#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { makeGenerateCommand, packageNamespace } from "@party-stack/ontology-spec/generate";
import {
    decodeDeployment,
    encodeGraph,
    encodeRelease,
    lockfile,
    type ModuleLock,
} from "@party-stack/ontology-storage/module";
import { Console, Effect, Option } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { writeMigration } from "./migrate.js";
import {
    ONTOLOGY_PULL_CONFIG_PATH,
    ONTOLOGY_IR_PATH,
    discoverOntologyPullConfigPath,
    loadTarget,
    writePulledOntology,
} from "./pull.js";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
};

const configPath = discoverOntologyPullConfigPath(process.cwd());
const target = (name: string) => {
    if (!configPath) throw new Error("Create " + ONTOLOGY_PULL_CONFIG_PATH + " before using a target.");
    return loadTarget(configPath, name);
};
function run(body: () => Promise<string>) {
    return Effect.tryPromise({
        try: body,
        catch: (cause) => new CliError.UserError({ cause }),
    }).pipe(Effect.flatMap((message) => Console.log(message)));
}

const pull = Command.make(
    "pull",
    {
        target: Flag.String("target").pipe(Flag.withDefault("default")),
        namespace: Flag.String("namespace").pipe(Flag.withDefault(packageNamespace(process.cwd()))),
        includeIds: Flag.Boolean("include-ids").pipe(
            Flag.withDescription("Retain provider identities in the output"),
            Flag.withDefault(false)
        ),
    },
    (options) =>
        run(async () => {
            const config = (await target(options.target)).pull;
            if (!config) throw new Error("This target does not provide metadata.");
            const { nodePlatform } = await import("@party-stack/node-runtime");
            const path = resolve(ONTOLOGY_IR_PATH);
            await writePulledOntology(config, path, { platform: nodePlatform() }, options);
            return "Generated ontology and declarations in " + dirname(path);
        })
).pipe(Command.withDescription("Pull ontology metadata using " + ONTOLOGY_PULL_CONFIG_PATH));

const build = Command.make(
    "build",
    {
        frozen: Flag.Boolean("frozen-lockfile").pipe(
            Flag.withDefault(false),
            Flag.withDescription("Require an existing ontology.lock for an assembled application")
        ),
        update: Flag.Boolean("update-lockfile").pipe(
            Flag.withDefault(false),
            Flag.withDescription("Record new dependency choices in ontology.lock")
        ),
        module: Flag.String("module").pipe(Flag.withDefault("src/ontology/module.ts")),
        out: Flag.String("out").pipe(
            Flag.withDescription("Release file, defaults to .ontology/<digest>.json"),
            Flag.optional
        ),
    },
    ({ module, out, frozen, update }) =>
        run(async () => {
            if (update && frozen) throw new Error("Choose either --frozen-lockfile or --update-lockfile.");
            const file = resolve("ontology.lock");
            const present = existsSync(file);
            const { bundleDeployment } = await import("../bundle.js");
            const saved = present ? (JSON.parse(readFileSync(file, "utf8")) as ModuleLock) : undefined;
            if (present && (!saved || saved.format !== 1 || !saved.packages))
                throw new Error("Invalid ontology.lock.");
            if (frozen && !present)
                throw new Error("Missing ontology.lock. Run an initial build with --update-lockfile first.");
            const release = await Effect.runPromise(bundleDeployment(module, update ? "update" : saved));
            const graph = "nodes" in release;
            const payload = graph ? encodeGraph(release) : encodeRelease(release);
            const path = resolve(Option.getOrElse(out, () => ".ontology/" + release.id + ".json"));
            if (path === file) throw new Error("The release and lockfile paths must differ.");
            mkdirSync(dirname(path), { recursive: true });
            if (existsSync(path)) {
                // Equivalent definitions can differ only in declaration order.
                // Verify the existing bundle in full before reusing its identity.
                try {
                    decodeDeployment(readFileSync(path, "utf8"), release.id);
                } catch (cause) {
                    throw new Error("Refusing to replace a different or invalid release in " + path, {
                        cause,
                    });
                }
            } else writeFileSync(path, payload, { flag: "wx" });
            if (graph && (update || !present)) {
                const text = JSON.stringify(lockfile(release), null, 2) + "\n";
                if (!present) writeFileSync(file, text, { flag: "wx" });
                else {
                    const temp = file + "." + crypto.randomUUID();
                    writeFileSync(temp, text, { flag: "wx" });
                    try {
                        renameSync(temp, file);
                    } finally {
                        if (existsSync(temp)) unlinkSync(temp);
                    }
                }
            }
            return "Built " + release.id + " at " + path;
        })
).pipe(Command.withDescription("Build a portable, content-addressed release"));

const releaseFlags = {
    release: Flag.String("release"),
    target: Flag.String("target"),
    expect: Flag.String("expect").pipe(
        Flag.withDescription("Require this release ID before loading target configuration"),
        Flag.optional
    ),
};

const openRelease = async (options: { release: string; target: string; expect: Option.Option<string> }) => {
    const release = decodeDeployment(
        readFileSync(options.release, "utf8"),
        Option.getOrUndefined(options.expect)
    );
    const destination = await target(options.target);
    const { nodePlatform } = await import("@party-stack/node-runtime");
    return { release, destination, platform: nodePlatform() };
};

const plan = Command.make("plan", releaseFlags, (options) =>
    run(async () => {
        const { release, destination, platform } = await openRelease(options);
        if (!destination.review) throw new Error("This target does not support installation review.");
        const result = await Effect.runPromise(
            Effect.scoped(destination.review(release)).pipe(Effect.provide(platform))
        );
        return JSON.stringify(result, null, 2);
    })
).pipe(Command.withDescription("Stage a release and print its deployment plan and review digest"));

const deploy = Command.make(
    "deploy",
    {
        ...releaseFlags,
        review: Flag.String("review").pipe(
            Flag.withDescription("Approve the digest returned by ontology plan"),
            Flag.optional
        ),
    },
    (options) =>
        run(async () => {
            const { release, destination, platform } = await openRelease(options);
            if (!destination.deploy) throw new Error("This target does not support deployment.");
            const review = Option.getOrUndefined(options.review);
            if (destination.review && !review)
                throw new Error("Supply the digest from ontology plan with --review.");
            if (!destination.review && review !== undefined)
                throw new Error("This target does not support installation review.");
            const result = await Effect.runPromise(
                Effect.scoped(destination.deploy(release, review)).pipe(Effect.provide(platform))
            );
            if (result.id !== release.id) throw new Error("The target returned a different release ID.");
            return (
                (result.changed ? "Deployed " : "Already installed ") + result.id + " on " + options.target
            );
        })
).pipe(Command.withDescription("Deploy a verified release to a configured target"));

const migrate = Command.make("migrate").pipe(
    Command.withSubcommands([
        Command.make(
            "generate",
            {
                from: Flag.String("from").pipe(Flag.withDescription("Previous release file")),
                to: Flag.String("to").pipe(
                    Flag.withDescription("New ontology or module"),
                    Flag.withDefault(ONTOLOGY_IR_PATH)
                ),
                outDir: Flag.String("outDir").pipe(
                    Flag.withDescription("New directory for the editable migration and schema snapshots")
                ),
            },
            (options) =>
                run(async () => {
                    const { path, review } = await writeMigration(options);
                    return (
                        "Wrote " + path + (review ? " (" + review + " decisions required before build)" : "")
                    );
                })
        ).pipe(Command.withDescription("Draft and type an upgrade from a previous release")),
    ])
);

Command.make("ontology").pipe(
    Command.withDescription("Generate and pull ontology files, build releases and deploy modules"),
    Command.withSubcommands([
        makeGenerateCommand({ valuesImportPath: "@party-stack/ontology/values" }),
        build,
        migrate,
        plan,
        deploy,
        ...(configPath ? [pull] : []),
    ]),
    Command.run({ version }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
);
