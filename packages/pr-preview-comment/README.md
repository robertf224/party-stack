# PR preview comment

`@party-stack/pr-preview-comment` keeps one comment on a pull request that shows each preview deploy's status, link
and QR code, and updates it in place as deploys run. It replaces a GitHub deployment or comment per deploy.

On a pull request whose web app redeployed, whose API failed to, and whose docs weren't redeployed, it looks
like this:

> ### 🚀 Previews
>
> <sub><a href="https://github.com/acme/app/commit/4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39"><code>4f2a9c1</code></a> · 🛠️ <a href="https://github.com/acme/app/actions/runs/123">Build logs</a></sub>
>
> <table>
> <tr><th>Application</th><th>Status</th><th>Link</th><th>QR code</th></tr>
> <tr><td><b>Web app</b></td><td>✅ Ready</td><td><a href="https://pr-42-web-2.acme.dev">Open</a></td><td><details><summary>📱 View</summary><pre>█████████████████████████████
> ██ ▄▄▄▄▄ █▄▄▄ ▀▀▄█▄█ ▄▄▄▄▄ ██
> ██ █   █ ██▄▀ ▀  █ █ █   █ ██
> ██ █▄▄▄█ ██▀▄  ▀██▄█ █▄▄▄█ ██
> ██▄▄▄▄▄▄▄█ ▀▄▀▄▀ █ █▄▄▄▄▄▄▄██
> ██▄▄█▄ █▄█▀▄▀▀█▀▀ ▄▀▄▀▀▀▀▀▄██
> ██▄█▀▄  ▄█▄▄█ █▄█ ▄ ▄█▄ ▀▀ ██
> ██ ▀█▀██▄██▄  ▄▀▀ ▀▄▄█▀██▀▄██
> ██ ▄▀▀█ ▄ ▀█ █▄▄█▄█ ▀▀▄  ▄ ██
> ██▄█▄█▄▄▄█▀▀ ▄▄▄██ ▄▄▄ █  ███
> ██ ▄▄▄▄▄ ██▀▀ ▄▀▄█ █▄█ ███ ██
> ██ █   █ █ ▀█  ▀ ▄▄▄ ▄▄██ ▀██
> ██ █▄▄▄█ █▀█▀ ██▀ ██▀▀ ▄   ██
> ██▄▄▄▄▄▄▄█▄██▄▄██▄▄▄▄██▄██▄██
> █████████████████████████████</pre></details></td></tr>
> <tr><td><b>API</b></td><td>❌ Failed<br><sub>The upload was refused.</sub></td><td><a href="https://pr-42-api.acme.dev">Open</a></td><td><details><summary>📱 View</summary><pre>█████████████████████████████
> ██ ▄▄▄▄▄ ██▄▄ ▀▀ █ █ ▄▄▄▄▄ ██
> ██ █   █ █▀▄  █▀█ ▀█ █   █ ██
> ██ █▄▄▄█ █▄▀ █▄███▄█ █▄▄▄█ ██
> ██▄▄▄▄▄▄▄█▄▀▄█ █ █▄█▄▄▄▄▄▄▄██
> ██▄ █▀█ ▄▄█▄ █▄▄  ▄▀█▀  ▀▀███
> ██▄█   ▀▄▄ ▄▀ ▄▄▀▄▄█▄██ █▄ ██
> ██▀▀████▄▀▄  █ ▀█  ▄▄▀███▀▄██
> ██ █▀▄▄█▄█ █ ▀▄█▄▄▄ ▀ ▄ ▀▄ ██
> ██▄█████▄█▀▀ ▀█▄▄█ ▄▄▄ █▄████
> ██ ▄▄▄▄▄ █ ██▄█▄▀█ █▄█ ███▄██
> ██ █   █ ██▄▄▀▄ ▀▄▄▄ ▄▄█▄▀▀██
> ██ █▄▄▄█ █▀███▄▄▄ ▀ ▀▀▀▄▄█ ██
> ██▄▄▄▄▄▄▄█▄█▄▄▄██▄▄▄▄██▄██▄██
> █████████████████████████████</pre></details></td></tr>
> <tr><td><b>Docs</b></td><td>✅ Ready<br><sub>from <a href="https://github.com/acme/app/commit/9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807"><code>9e8d7c6</code></a></sub></td><td><a href="https://pr-42-docs.acme.dev">Open</a></td><td><details><summary>📱 View</summary><pre>█████████████████████████████
> ██ ▄▄▄▄▄ █▀▄█▀ ▀█ ██ ▄▄▄▄▄ ██
> ██ █   █ █▄   ▄█▄ ▄█ █   █ ██
> ██ █▄▄▄█ █ ▀█▀██▄  █ █▄▄▄█ ██
> ██▄▄▄▄▄▄▄█ ▀▄█ █▄█▄█▄▄▄▄▄▄▄██
> ██▄ ▀ ▀▀▄ ██ ▀▄ ▄▄ █ ▄▄█▄▄▀██
> ██▄▀▄▀▄▄▄▀▄▄▄▀  ▄▀▀█   ██▄▄██
> ██▄▄▄█▀▄▄ ██▀█▀▄██▄▀  █ ▀▄ ██
> ██▄▀  ▄▄▄ ▀▄  ▀ ▀▀▀██▄ █▄▀▄██
> ██▄▄▄▄▄█▄▄▀█▄▀ █▀  ▄▄▄  ▄█▀██
> ██ ▄▄▄▄▄ █▄▀ ▀ █▀  █▄█  ▀▄ ██
> ██ █   █ █▀ ▄▄  ▄▀  ▄   ▀▄███
> ██ █▄▄▄█ █▀▄▀▀  ██▀ █▄▄▀▄█▄██
> ██▄▄▄▄▄▄▄█▄██▄▄▄▄█▄█▄▄███▄▄██
> █████████████████████████████</pre></details></td></tr>
> </table>
>
> <details><summary>🕰️ Earlier previews</summary>
>
> <table>
> <tr><th>Application</th><th>Commit</th><th>Link</th></tr>
> <tr><td>Web app</td><td><a href="https://github.com/acme/app/commit/9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807"><code>9e8d7c6</code></a></td><td><a href="https://pr-42-web.acme.dev">Open</a></td></tr>
> </table>
> </details>
>
> <sub>Powered by <a href="https://github.com/robertf224/party-stack/tree/main/packages/pr-preview-comment">@party-stack/pr-preview-comment</a></sub>

Under the heading are the commit the run is for and a link to its build logs, then a table with one row
per application:

- **Status:** not deployed, building, ready or failed, with the error when a deploy fails. A preview that a
  run doesn't redeploy keeps its last status, marked with the commit it came from.
- **Link:** the preview's URL. A preview being rebuilt keeps its last link until the new one is ready.
- **QR code:** a collapsed QR code for the link, so a phone can open it from a desktop screen. A deploy that hosts its own
  QR code image, such as an Expo update, can pass that instead.

When a preview's link changes, its previous link moves to a collapsed **Earlier previews** section, which keeps the
last 20.

## In CI

The `pr-preview-comment` command needs `GITHUB_TOKEN` with `pull-requests: write`, and reads the pull request
and commit from the GitHub Actions run. Outside a pull request, such as on a push to `main`, it does nothing.

```yaml
- run: vp exec pr-preview-comment start @acme/studio @acme/gateway
- run: vp run --filter "./apps/*" publish
- if: always()
  run: vp exec pr-preview-comment finish
```

To list only the applications a change affects, pass `start` the packages that
[`vp-affected`](../vite-plus-affected) selects. A change that affects none gets no comment:

```bash
apps=$(vp exec vp-affected --list deploy-preview) && vp exec pr-preview-comment start $apps
```

- `start <package>...` lists the applications, adding ones the comment doesn't list yet at the end. It finds each
  package among the pnpm workspace's packages. An application's id is its package name, such as `@acme/studio`, and its label is its package.json's `displayName`, or the name without its scope, such as `studio`. Each keeps its last status until it
  reports. With no packages, and no comment yet, it posts nothing. `start` is optional: a deploy that reports
  without it gets a row, labeled with its id.
- `report [id] --status building|ready|failed [--url <url>] [--qr-image <url>] [--error <message>]` records
  what a deploy reports. The id is a package name, and by default the package of the directory it runs in.
- `finish` marks any preview still building as failed, since its deploy never finished.

## From an Effect program

Deploy scripts written with Effect use the `PreviewComment` service. `track` reports building, runs the deploy,
then reports ready with its link, or failed with its error. It's for the package of the directory the script runs
in, which is the app's own for a package's task; pass `{ id }` to report for another:

```ts
import { PreviewComment, PullRequestComments } from "@party-stack/pr-preview-comment";

const publish = Effect.gen(function* () {
    const comment = yield* PreviewComment;
    // deployPreview: an Effect that deploys and returns the preview's URL.
    yield* comment.track(deployPreview.pipe(Effect.map((url) => ({ url }))));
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
