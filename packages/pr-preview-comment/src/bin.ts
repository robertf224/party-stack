#!/usr/bin/env node
import { NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { CurrentBuildContext, LocalGit } from "@party-stack/effect-git";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { PreviewComment, PreviewCommentError } from "./PreviewComment.js";
import { PullRequestComments } from "./PullRequestComments.js";

const start = Command.make(
    "start",
    {
        targets: Argument.String("target").pipe(
            Argument.variadic(),
            Argument.withDescription(
                "A preview to list, as id=Label, such as studio=Studio. Listed in this order."
            )
        ),
    },
    Effect.fnUntraced(function* ({ targets }) {
        const parsed = [];
        for (const target of targets) {
            const at = target.indexOf("=");
            if (at <= 0)
                return yield* new PreviewCommentError({
                    message: `Give each target as id=Label, not ${target}.`,
                });
            parsed.push({ id: target.slice(0, at), label: target.slice(at + 1) });
        }
        yield* (yield* PreviewComment).start(parsed);
    })
).pipe(
    Command.withDescription(
        "Begin a run: list the applications, after any already listed, each keeping its last status until it reports."
    )
);

const report = Command.make(
    "report",
    {
        id: Argument.String("id").pipe(Argument.withDescription("The preview's id, as start listed it.")),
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
        yield* (yield* PreviewComment).report(id, {
            status,
            url: Option.getOrUndefined(url),
            qrImage: Option.getOrUndefined(qrImage),
            error: Option.getOrUndefined(error),
        });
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
            Layer.provide(CurrentBuildContext.layer.pipe(Layer.provide(LocalGit.layer()))),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeHttpClient.layerUndici))
        )
    ),
    NodeRuntime.runMain
);
