# @party-stack/vite-plugin-worktree-dev

## 0.3.0

### Minor Changes

- b1a2bde: Start a stopped Portless proxy with the user's Portless settings instead of forcing HTTP on port 1355. Explicit `PORTLESS_HTTPS`, `PORTLESS_PORT`, and `PORTLESS_TLD` come first, then the scheme, port, and TLDs Portless persisted from its last run, then Portless's defaults (HTTPS on 443), so worktree origins and the CORS allowlists that name them stay stable across restarts. A running proxy is still reused, and concurrent starts still share one daemon.

    The port is pinned so a failed start never falls back to another port. Interactive terminals let Portless prompt for sudo and certificate trust; non-interactive starts never change trust and fail with the commands that set up the privileged port or trust the local CA, rather than silently downgrading.

## 0.2.1

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.

## 0.2.0

### Minor Changes

- cbdc5f7: Add a worktree dev Vite plugin with transitive Portless installation, package-derived
  hostnames, automatic branch or stable directory-hash prefixes for linked worktrees, an optional app name override, proxy startup, HMR, and route cleanup.
  Enable named local URLs by default in the TanStack Start build config.
  Preserve the configured Vite port for direct localhost access, falling back to an
  available port when occupied while registering the actual port with Portless.
  Print the named URL as `Worktree` and the direct localhost URL as `Local`.

    Link missing, gitignored `.env` and `.env.local` files independently from the matching app in the primary
    checkout before development env loading. Preserve existing files and symlinks,
    support disabling env linking, and leave builds, previews,
    tests, and task metadata discovery untouched.

    Expose the resolved development origin for app authentication and callback URLs.
    Use it as Issue Tracker's development auth base URL so worktree logins pass origin validation.
