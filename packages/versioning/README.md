# Versioning

`@party-stack/versioning` computes release versions automatically from git history. A
strategy is an Effect that returns an Effect `SemVer` and declares what it needs; `Monoversion`
needs `Git` from `@party-stack/effect-git`.

```ts
import { LocalGit } from "@party-stack/effect-git";
import { Monoversion } from "@party-stack/versioning";
import { Effect } from "effect";

const program = Effect.gen(function* () {
    const version = yield* Monoversion.make({ major: 1, timeZone: "America/New_York" });
    return String(version); // "1.20261206.3"
}).pipe(Effect.provide(LocalGit.layer()));
```

## Monoversion

One version line for a repository:

- A commit on the mainline's first-parent history gets `MAJOR.YYYYMMDD.N`, where N counts the
  earlier mainline commits that day: `1.20261231.0`, `1.20261231.1`, `1.20270101.0`.
- Any other commit, such as a pull request's merge commit, gets a prerelease of the next version
  after the mainline commit it builds on: `1.20261206.2-rc.3.gab12cd34`. Here 3 counts its
  commits that are not on the mainline, and `ab12cd34` is its abbreviated id. It sorts after
  `1.20261206.1` and before whatever main releases next.

Versions only increase along the mainline. A commit is dated by the latest committer time up to
and including it, so a rebased commit with an old timestamp still sorts after its parent.

The major version is yours to bump for breaking changes. Putting the date in the minor version
keeps a new year from looking like a breaking change, unlike calendar versions such as
`2026.49.3`, which systems like Apollo read as a new major every January.

Options:

- `major` (required).
- `mainline`: defaults to the branch `origin/HEAD` points at, else `origin/main`.
- `revision`: defaults to `HEAD`.
- `timeZone`: decides which date a commit falls on. Defaults to UTC.

CI must check out full history, such as `actions/checkout` with `fetch-depth: 0`, so that the
whole mainline is available. Monoversion fails on a shallow clone rather than miscount.

Versions have no build metadata. They often become container image tags, which cannot contain
`+`, so the commit id is part of the prerelease instead.

## SemVer

Strategies return `SemVer` values from `effect`. `SemVer.format` formats one (`String(version)` gives `SemVer(…)`),
`SemVer.isPrerelease` tells previews apart, and `SemVer.Order` sorts by SemVer precedence.
