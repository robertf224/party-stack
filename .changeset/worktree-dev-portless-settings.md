---
"@party-stack/vite-plugin-worktree-dev": minor
---

Start a stopped Portless proxy with the user's Portless settings instead of forcing HTTP on port 1355. Explicit `PORTLESS_HTTPS`, `PORTLESS_PORT`, and `PORTLESS_TLD` come first, then the scheme, port, and TLDs Portless persisted from its last run, then Portless's defaults (HTTPS on 443), so worktree origins and the CORS allowlists that name them stay stable across restarts. A running proxy is still reused, and concurrent starts still share one daemon.

The port is pinned so a failed start never falls back to another port. Interactive terminals let Portless prompt for sudo and certificate trust; non-interactive starts never change trust and fail with the commands that set up the privileged port or trust the local CA, rather than silently downgrading.
