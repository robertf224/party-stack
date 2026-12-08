#!/usr/bin/env node
import { NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { CurrentBuildContext, LocalGit } from "@party-stack/effect-git";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { readApplications } from "./Application.js";
import { PreviewComment } from "./PreviewComment.js";
import { PullRequestComments } from "./PullRequestComments.js";

const start = Command.make(
    "start",
    {
        applications: Argument.String("package").pipe(
            Argument.variadic(),
            Argument.withDescription(
                "An application's package name, such as @acme/studio. It's the application's id, and its label is its package.json's displayName, or the name without its scope. Listed in this order."
            )
        ),
    },
    Effect.fnUntraced(function* ({ applications }) {
        const targets = yield* readApplications(applications);
        yield* (yield* PreviewComment).start(targets);
    })
).pipe(
    Command.withDescription(
        "Begin a run: list the applications, after any already listed, each keeping its last status until it reports. With none, and no comment yet, it posts nothing."
    )
);

const report = Command.make(
    "report",
    {
        id: Argument.String("id").pipe(
            Argument.optional,
            Argument.withDescription(
                "The application's id, its package name. By default, the package of the directory this runs in."
            )
        ),
        status: Flag.Literals("status", ["building", "ready", "failed"]).pipe(
            Flag.withDescription("Where the deploy stands.")
        ),
        url: Flag.String("url").pipe(Flag.optional, Flag.withDescription("The preview's link, once ready.")),
        qrImage: Flag.String("qr-image").pipe(
            Flag.optional,
            Flag.withDescription("A QR code image to show instead of generating one from the link.")
        ),
        error: Flag.String("error").pipe(
            Flag.optional,
            Flag.withDescription("What went wrong, for a failed deploy.")
        ),
    },
    Effect.fnUntraced(function* ({ id, status, url, qrImage, error }) {
        const comment = yield* PreviewComment;
        yield* comment.report(
            {
                status,
                url: Option.getOrUndefined(url),
                qrImage: Option.getOrUndefined(qrImage),
                error: Option.getOrUndefined(error),
            },
            { id: Option.getOrUndefined(id) }
        );
    })
).pipe(Command.withDescription("Record what a preview's deploy reports."));

const finish = Command.make(
    "finish",
    {},
    Effect.fnUntraced(function* () {
        yield* (yield* PreviewComment).finish;
    })
).pipe(Command.withDescription("End a run: a preview still building didn't finish, so it failed."));

Command.make("pr-preview-comment").pipe(
    Command.withDescription(
        "Keep one pull request comment that shows each preview's status, link and QR code."
    ),
    Command.withSubcommands([start, report, finish]),
    Command.run({ version: "0.1.0" }),
    Effect.provide(
        PreviewComment.layer.pipe(
            Layer.provide(PullRequestComments.layerGitHub),
            Layer.provide(CurrentBuildContext.layer),
            Layer.provideMerge(LocalGit.layer()),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeHttpClient.layerUndici))
        )
    ),
    NodeRuntime.runMain
);
