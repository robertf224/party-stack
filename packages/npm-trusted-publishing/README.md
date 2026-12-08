# npm trusted publishing

`@party-stack/npm-trusted-publishing` sets up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) for every public package in a pnpm workspace, so a GitHub Actions workflow publishes them with short-lived OIDC credentials instead of an `NPM_TOKEN` secret, and npm attaches provenance.

It's private to this workspace, which runs it through `vp run npm-trusted-publishing-setup` and `vp run npm-trusted-publishing-check`.

npm can only trust a publisher for a package that already exists, so each new package needs one step with a maintainer's npm login. `setup` does that from the command line, without the npm website.

```bash
npm-trusted-publishing setup --repository acme/tools --workflow publish.yml [--dry-run]
npm-trusted-publishing check [--allow-token-fallback] [--setup-command "vp run npm-trusted-publishing-setup"]
```

## setup

Run it on your machine after adding a public package, or a napi-rs target. It needs npm 11.15 or later (`npm install -g npm@latest`), an npm login (`npm login`) and 2FA on your npm account. For each public workspace package, and each napi-rs platform package (`name-darwin-arm64` and so on, from `napi.targets`), it:

1. publishes a placeholder version, `0.0.0-placeholder` under the `placeholder` dist-tag, when npm doesn't have the package yet. The first real release publishes over it as `latest`.
2. adds a GitHub Actions trusted publisher for the repository and workflow file, with `npm trust github`, when the package has none.
3. sets the package's publishing access to "Require two-factor authentication and disallow tokens", with `npm access set mfa=publish`, when it just gave the package its trusted publisher. Trusted publishing and a person with 2FA can still publish; an npm access token can't, even a leaked one. Each change needs its own 2FA approval, which npm's 2FA skip doesn't cover, and npm can't report the setting, so packages that were already trusted keep theirs.

It leaves alone a package that already trusts a different publisher, including its publishing access, and lists it at the end, so you can revoke that one with `npm trust revoke`. Running it again changes nothing. `--dry-run` lists what it would change.

It skips a package whose latest version came through trusted publishing from this repository's workflow, which its public provenance on the registry shows without a login. Reading trust with `npm trust list` needs 2FA, so a run only asks about new packages and ones not yet released this way. When it does ask, approve with "skip 2FA for the next 5 minutes" so the rest runs without asking again; disallowing tokens on a newly trusted package asks once more. Prompts need a terminal, so run it yourself rather than from CI or an agent.

## check

Run it in the publishing job, before publishing, with `id-token: write`. For each package with a version npm doesn't have yet, it checks that npm has the package and trusts this job. It asks npm the way `npm publish` does, by exchanging the job's GitHub OIDC token for a publish token. It fails before anything publishes, naming the packages to set up and the command to run (`--setup-command`).

While a token still publishes what trusted publishing can't, `--allow-token-fallback` turns the failures into warnings. npm tries trusted publishing first for each package and falls back to `NPM_TOKEN` when the package has no matching publisher, so packages can move over one at a time.

## In a workspace

```yaml
permissions:
    id-token: write
steps:
    - run: npm-trusted-publishing check
    - run: pnpm changeset publish # or any `npm publish`; npm 11.5.1 or later uses trusted publishing
```

The `testing` export has in-memory npm, registry and OIDC layers for testing code built on `setup` and `check`.
