# @party-stack/ontology-tanstack-db

Use this adapter to supply an existing Party Stack replica to TanStack DB.
For a new app, the SDK's [native query hooks](../ontology-react/README.md)
can plan a whole query, including correlated selections and grouped results.
The adapter receives TanStack DB's requested subsets. Its join, projection and
other remaining operators run in TanStack DB.

## Install and generate

```sh
pnpm add @party-stack/ontology @party-stack/ontology-tanstack-db @tanstack/db@1.0.0-rc.1.8
# Optional React bindings
pnpm add @tanstack/react-db@1.0.0-rc.1.8
pnpm exec ontology-tanstack-db setup
pnpm exec ontology-tanstack-db check
pnpm exec ontology-tanstack-db generate
```

Use `--core-only` with setup and check if the app does not use React DB.
The [shared patch package](../dependency-patches/README.md) contains the
ordered-window and Suspense fixes. Setup changes your pnpm workspace
configuration and installs the patches. Review and commit that configuration
and lockfile. The native SDK does not need these patches.

`generate` accepts the same input, output, namespace and extension options
as `ontology generate`. It adds `collections.ts` alongside the ordinary
`query.ts` builder. The exported `objects` and `cachedObjects` are descriptors.
Importing them starts no reads. `--no-live` skips both files.

## Connect a view

```ts
import { createTanStackDb } from "@party-stack/ontology-tanstack-db";
import { queryOnce } from "@tanstack/db";
import { objects, cachedObjects } from "./ontology/generated/collections";

const db = createTanStackDb(ontology);
try {
    const issues = db.client.collection(objects.Issue);
    const cached = db.client.collection(cachedObjects.Issue);
    const first = await queryOnce((q) =>
        q
            .from({ issue: issues })
            .orderBy(({ issue }) => issue.title)
            .limit(20)
    );
    const resident = await queryOnce((q) => q.from({ issue: cached }));
} finally {
    await db.cleanup();
}
```

Create one adapter per view. In React, pass its client to
`<DbProvider client={db.client}>` from `@tanstack/react-db` and use the
descriptors in your TanStack queries. The [DB fragments package](../db-fragments/README.md)
supports component selections over those descriptors. The native ontology
provider and native hooks work independently.

The adapter subscribes to the replica's public local query feed. A normal
collection acquires demand for its visible subset and waits until its local
feed has applied that revision. A cached collection only retains local rows.
Send writes through ontology actions. Call `db.cleanup()` before closing the
view. The adapter owns its collections, and the caller owns the ontology.

## Effect and storage

Use `yield* makeTanStackDb(replica)` for a scoped `DbClient`. Use
`makeReplicatedCollection` for a single collection. Its read limits can
tighten the [replica's limits](../ontology/read-limits.md). If TanStack DB
removes a limit before asking for rows, only the unbounded read cap can apply.
Point reads can reuse a positive match held by another acquired query.
A missing row needs proof of absence.

For a standalone table, `makeLocalCollection` and `createLocalCollection`
store data in a supplied runtime. Those collections have no upstream ontology.
