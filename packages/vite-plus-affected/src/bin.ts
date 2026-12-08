#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { GitBuildContext, GitHubActions, LocalGit } from "@party-stack/effect-git";
import { Config, Console, Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { affected, AffectedError, type Selection } from "./Affected.js";
import * as TaskGraph from "./TaskGraph.js";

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
                ? "No package changed."
                : `Changed: ${selection.changed.map(({ name }) => name).join(", ")}.`,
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
                "Print the affected packages, with their dependents, one per line, instead of running a task. With a task, only the packages that define it."
            )
        ),
        task: Argument.String("task").pipe(
            Argument.optional,
            Argument.withDescription("The task for vp run to run in each affected package that has it.")
        ),
        args: Argument.String("args").pipe(
            Argument.variadic(),
            Argument.withDescription("Arguments vp run passes to the task.")
        ),
    },
    Effect.fnUntraced(function* ({ since, list, task, args }) {
        const selection = yield* select(since);
        const graph = yield* TaskGraph.read;
        // Dependents come from Vite+'s own package graph, the one vp run follows.
        const reached = TaskGraph.withDependents(
            graph,
            selection.changed.map(({ directory }) => directory)
        );
        if (list) {
            const listed = Option.match(task, {
                onNone: () => TaskGraph.names(graph, reached),
                onSome: (task) => TaskGraph.withTask(graph, reached, task),
            });
            for (const name of listed) yield* Console.log(name);
            return;
        }
        if (Option.isNone(task)) return yield* new AffectedError({ message: "Name a task to run." });
        const targets = TaskGraph.withTask(graph, reached, task.value);
        yield* Console.error(describe(selection));
        if (targets.length === 0) {
            return yield* Console.error(`No affected package has a ${task.value} task.`);
        }
        yield* Console.error(`Running ${task.value} in ${targets.join(", ")}.`);
        const filters = targets.flatMap((name) => ["--filter", name]);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exitCode = yield* spawner
            .exitCode(
                ChildProcess.make("vp", ["run", ...filters, task.value, ...args], {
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
).pipe(Command.withDescription("Run a Vite+ task only in the packages a change affects."));

command.pipe(
    Command.run({ version: "0.0.0" }),
    Effect.provide(Layer.provideMerge(LocalGit.layer(), NodeServices.layer)),
    NodeRuntime.runMain
);
