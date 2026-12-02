# Party Stack dependency patches

This CLI registers exact-version patches in a pnpm workspace. Run setup once and commit the
workspace configuration and lockfile. Ordinary installs then apply the patches before the
application builds. The CLI supports pnpm 10.34.6 and newer 10.x, and pnpm 11.x.

| Group                   | Upstream package                                 | Fix                                                              |
| ----------------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| `tanstack-db` (default) | `@tanstack/db@1.0.0-rc.1.4`                      | Bounded ordered query prefixes                                   |
| `tanstack-db`           | `@tanstack/react-db@1.0.0-rc.1.4`                | Synchronous Suspense readiness and initial-load retries          |
| `expo-worker`           | `@ammarahmed/react-native-workers@1.1.0-alpha.0` | Android headless module selection and safe Expo/Hermes teardown  |
| `op-sqlite`             | `@op-engineering/op-sqlite@18.2.5`               | iOS installation and async callbacks in the worker's own runtime |

## Using the published CLI

```sh
pnpm dlx @party-stack/dependency-patches setup
pnpm dlx @party-stack/dependency-patches setup --group expo-worker
pnpm dlx @party-stack/dependency-patches setup --group op-sqlite
pnpm dlx @party-stack/dependency-patches check --group op-sqlite
```

Run the commands for the groups your application uses. `setup` pins the CLI package and its
integrity as a pnpm config dependency and registers workspace-relative patch paths. Repeated
setup preserves existing core-only selections and unrelated entries. Setup migrates the selected
group from the canonical paths of `@party-stack/tanstack-db-patches` or the `@party-stack/patches`
preview. It removes the old config dependency after its last patch path migrates. Conflicting
custom patches require manual reconciliation.

Use `--core-only` for TanStack DB alone, `--no-core-only` to add React DB later, `--no-install` to register the patches
before installing, and `--cwd` to target a workspace. `check` validates the installed
versions and patched source. Use the same group and options as setup.

## Testing a local build

Build and pack from the Party Stack checkout.

```sh
pnpm exec vp run @party-stack/dependency-patches#build
pnpm --dir packages/dependency-patches pack --pack-destination /tmp
```

Unpack the resulting archive inside the consuming workspace, then run the packed CLI.

```sh
mkdir -p vendor/party-stack-dependency-patches
tar -xzf /tmp/party-stack-dependency-patches-0.2.1.tgz -C vendor/party-stack-dependency-patches --strip-components=1
node vendor/party-stack-dependency-patches/lib/cli.js setup --local --group expo-worker
node vendor/party-stack-dependency-patches/lib/cli.js check --local --group expo-worker
```

Keep the patch files available at the registered paths for future installs. The
[distribution test](./scripts/verify-distribution.mjs) exercises the packed executable and
frozen reinstalls. The [ordered-window contract](./ordered-window.md) describes the TanStack
DB fix. See the [worker package](../expo-worker/README.md) for the native runtime fixes.
