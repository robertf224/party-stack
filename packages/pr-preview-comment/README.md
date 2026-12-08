# PR preview comment

`@party-stack/pr-preview-comment` keeps one comment on a pull request that shows each preview deploy's status, link
and QR code, and updates it in place as deploys run. It replaces a GitHub deployment or comment per deploy.

The comment has a heading with a summary line: the commit, how many previews are ready, building,
failed or not deployed, and a link to the CI run. Under it is a table with one row per preview:

- **Status:** not deployed, building, ready or failed, with the error when a deploy fails. A preview that a
  run doesn't redeploy keeps its last status, marked with the commit it came from.
- **Link:** the preview's URL. A preview being rebuilt keeps its last link until the new one is ready.
- **QR:** a collapsed QR code for the link, so a phone can open it from a desktop screen. A deploy that hosts its own
  QR code image, such as an Expo update, can pass that instead.

When a preview's link changes, its previous link moves to a collapsed **Earlier previews** section, which keeps the
last 20.

## In CI

The `pr-preview-comment` command needs `GITHUB_TOKEN` with `pull-requests: write`, and reads the pull request
and commit from the GitHub Actions run. Outside a pull request, such as on a push to `main`, it does nothing.

```yaml
- run: vp exec pr-preview-comment start studio=Studio gateway=Gateway mobile=Mobile website=Website
- run: vp run --filter "./apps/*" publish
- if: always()
  run: vp exec pr-preview-comment finish
```

- `start <id=Label>...` lists the previews in order. Each keeps its last status until it reports.
- `report <id> --status building|ready|failed [--url <url>] [--qr-image <url>] [--error <message>]` records
  what a deploy reports.
- `finish` marks any preview still building as failed, since its deploy never finished.

## From an Effect program

Deploy scripts written with Effect use the `PreviewComment` service. `track` reports building, runs the deploy,
then reports ready with its link, or failed with its error:

```ts
import { PreviewComment, PullRequestComments } from "@party-stack/pr-preview-comment";

const publish = Effect.gen(function* () {
    // deployPreview: an Effect that deploys and returns the preview's URL.
    yield* (yield* PreviewComment).track("studio", deployPreview.pipe(Effect.map((url) => ({ url }))));
}).pipe(Effect.provide(PreviewComment.layer.pipe(Layer.provide(PullRequestComments.layerGitHub))));
```

`PreviewComment.layer` also needs effect-git's `GitBuildContext`, plus `FileSystem` and `Path`;
`PullRequestComments.layerGitHub` needs an `HttpClient`.

## How it works

- **The comment is its own store.** It embeds its state in a hidden HTML comment, and every change reads the
  comment, changes the state, and writes it back, so nothing else has to keep state between runs.
- **Deploys take turns.** Deploys running at once on one runner share a lock directory in `RUNNER_TEMP`, so no
  deploy writes over another's update.
- **QR codes are text.** GitHub's comments can't embed images without hosting them, so the QR code is drawn with
  half-block characters in a `<pre>`. Light modules are the drawn ones: GitHub's dark theme shows a normal code and
  its light theme an inverted one, and phone cameras read both.
- **GitHub's GraphQL API** finds the comment, creates it and updates it, through `effect/graphql`. The comment it
  looks for is the one this token wrote that carries the package's marker.
