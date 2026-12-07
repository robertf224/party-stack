#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { GitBuildContext, GitHubActions, LocalGit } from "@party-stack/effect-git";
import { Config, Console, Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { affected, AffectedError, type Selection } from "./Affected.js";

/**
 * The revision to compare with when `--since` is not given: in GitHub Actions, the pull request's
 * base or the commit a push replaced. None when the run has none, as for a new branch.
 */
const baseInCI = Effect.gen(function* () {
    const onGitHub = yield* Config.Boolean("GITHUB_ACTIONS").pipe(Config.withDefault(false));
    if (!onGitHub) {
        return yield* new AffectedError({
            message: "Pass --since <revision>. Outside GitHub Actions there is no base to compare with.",
        });
    }
    return yield* GitBuildContext.useSync((context) => context.baseCommit).pipe(
        Effect.provide(GitHubActions.layer)
    );
});

const select = Effect.fnUntraced(function* (since: Option.Option<string>) {
    const base = Option.isSome(since) ? since : yield* baseInCI;
    if (Option.isNone(base)) {
        const { packages } = yield* affected({ since: "HEAD" });
        return { packages, changed: packages, everything: Option.some("this run has no base commit") };
    }
    return yield* affected({ since: base.value });
});

const describe = (selection: Selection) =>
    Option.match(selection.everything, {
        onSome: (reason) => `Every package is affected: ${reason}.`,
        onNone: () =>
            selection.changed.length === 0
                ? "No package is affected."
                : `Changed: ${selection.changed.map(({ name }) => name).join(", ")}. Their dependents are affected too.`,
    });

const command = Command.make(
    "vp-affected",
    {
        since: Flag.String("since").pipe(
            Flag.optional,
            Flag.withDescription(
                "The revision to compare HEAD with. In GitHub Actions it defaults to the pull request's base, or the commit a push replaced."
            )
        ),
        list: Flag.Boolean("list").pipe(
            Flag.withDefault(false),
            Flag.withDescription(
                "Print the names of the changed packages, one per line, instead of running tasks."
            )
        ),
        tasks: Argument.String("task").pipe(
            Argument.variadic(),
            Argument.withDescription("Tasks for vp run to run in the affected packages and their dependents.")
        ),
    },
    Effect.fnUntraced(function* ({ since, list, tasks }) {
        const selection = yield* select(since);
        if (list) {
            for (const { name } of selection.changed) yield* Console.log(name);
            return;
        }
        if (tasks.length === 0)
            return yield* new AffectedError({ message: "Name at least one task to run." });
        yield* Console.error(describe(selection));
        if (selection.changed.length === 0) return;
        // "...name" selects a package and every package that depends on it, from Vite+'s own graph.
        const filters = selection.changed.flatMap(({ name }) => ["--filter", `...${name}`]);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exitCode = yield* spawner
            .exitCode(
                ChildProcess.make("vp", ["run", ...filters, ...tasks], {
                    stdin: "inherit",
                    stdout: "inherit",
                    stderr: "inherit",
                })
            )
            .pipe(Effect.mapError((error) => new AffectedError({ message: `vp run: ${error.message}` })));
        if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
            return yield* new AffectedError({ message: `vp run exited with code ${exitCode}.` });
        }
    })
).pipe(Command.withDescription("Run Vite+ tasks only in the packages a change affects."));

command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(Layer.provideMerge(LocalGit.layer(), NodeServices.layer)),
    NodeRuntime.runMain
);
