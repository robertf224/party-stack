---
"@party-stack/versioning": minor
---

Return Effect's `SemVer` instead of a `Version` class. Format it with `SemVer.format`, not `String(version)`, which now gives `SemVer(…)`. Use `SemVer.isPrerelease` for previews and `SemVer.Order` to sort.
