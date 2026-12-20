# Dependency patches

Flag every new dependency patch to the user, including its package, behavior and
reason. Each library owns the fixes needed by its consumers. The two commands
share a small Node helper at build time. The patch files stay in the library
that uses them. These commands support pnpm 10.34.6 and newer 10.x and pnpm 11.x.

- [TanStack DB adapter](../packages/ontology-tanstack-db/README.md) users run
  `pnpm exec ontology-tanstack-db setup` (add `--core-only` without React DB).
- [Expo worker](../packages/expo-worker/README.md) users who need OP-SQLite
  18.2.5 run `pnpm exec expo-worker setup`.

Each command copies the selected patches into the project, registers relative
paths in `pnpm-workspace.yaml` and runs `pnpm install`. Commit the patch files,
configuration and lockfile. Use the corresponding `check` command to verify
the installation. Existing config dependencies are removed only when all
of their patch paths have migrated. Consumers that already have their own
patch for a target must resolve that conflict first.

This repository points pnpm directly at the adapter’s patch files. Run
`vp run @party-stack/ontology-tanstack-db#verify-distribution` to exercise
both published tarballs in isolated projects, including a frozen reinstall
and migration from the shared package.

## `@op-engineering/op-sqlite@18.2.5`

The [worker patch](../packages/expo-worker/patches/@op-engineering__op-sqlite@18.2.5.patch)
binds the iOS JSI module to the runtime that requested it and isolates each
runtime’s callback dispatcher, database directory and shutdown state. This
lets the app and its worker use SQLite concurrently. Remove the patch when
upstream covers installation and callback isolation across both runtimes.

## `@tanstack/react-db@1.0.0-rc.1.8`

Explicitly approved on November 8, 2026, and ported to rc.1.8 on December 11, 2026
(the published files were rebundled in rc.1.7, so the runtime edits were reapplied by
hand; the source edits apply unchanged). Browser Suspense queries now start through
the observer's explicit preload before their first snapshot. Previously a
DbClient-backed graph started before preload registered demand, making a
synchronous on-demand answer suspend unnecessarily.

The patch also keeps failed initial queries in the native Suspense retry registry
until normal collection cleanup. A zero-delay removal could discard their errors
before React retried, repeatedly starting a failing load instead of reaching the
error boundary.

It changes `useLiveQuery.ts`, `useLiveSuspenseQuery.ts` and their published ESM/CJS
equivalents. It keeps the native Suspense binding, asynchronous loading and server
admission/hydration paths. Source-map directives are removed from the four modified
distribution files because their shipped maps describe the original code.

Readiness, StrictMode, asynchronous loading, errors and SSR/hydration regressions
live in `packages/ontology-react/src/*readiness*` and `query-lifecycle.browser.test.ts`.
Remove the patch when an upstream release passes those regressions unmodified.

## `@tanstack/db@1.0.0-rc.1.8`

Explicitly approved on November 9, 2026, and ported to rc.1.8 on December 11, 2026
(the published files were rebundled in rc.1.7, so the runtime edits were reapplied by
hand; two source import hunks were resolved by hand). Adds the optional adapter declaration
`sync.supportsOrderedWindow(options)` for exact finite prefixes under the full
ordering. Party Stack derives its declaration from typed ontology metadata:
filters and ordering must push down exactly, comparisons must match, and the
collection's non-null primary key ends the ordering. An admitted window's
comparator breaks ties by key (`compareKeys`), as DB's own top-k results do, so
the ordering need not state the key (added December 1, 2026).

Admitted direct queries use the existing bounded-prefix acquisition and repair
paths, compare the complete ordering, and skip the leading-field tie request.
For example, a 51-row page ordered by `updatedAt, id` no longer falls back to
loading every note because `Temporal.Instant` cannot form DB's scalar cursor.
Window growth rereads a larger prefix; this patch adds no composite cursor,
index, query-result cache, or new transport.

Absent or declined declarations preserve DB's conservative loading. Joins,
residual filters, computed sorts, unsupported comparison domains and incompatible
merged source views retain their existing fallback. DB rejects a negative window offset
since rc.1.8, so the patch's full-source path for one is no longer reachable. Existing optimistic headroom, request receipts, invalidation,
cancellation, ownership and retry machinery still apply.

The patch touches three modules: `types.ts`, `query/compiler/order-by.ts` and
`query/live/ordered-source-loader.ts`, plus their published ESM/CJS runtime and
declaration equivalents. Source-map directives are removed from the four edited
runtime files because their shipped maps describe the original code.

Regressions live in `packages/ontology-tanstack-db/src/ordered-window.test.ts` and
`orderedWindow.contract.test.ts`: typed admission, timestamp and boolean orders,
window growth, mixed-domain fallback, optimistic rollback and confirmation,
invalidation, late receipts, retry and scoped release. The upstream proposal is
in [ordered-window.md](../packages/ontology-tanstack-db/ordered-window.md).

Remove this patch after an upstream release supports
the same exact ordered-prefix contract and passes those regressions unmodified.
Keep the adapter declaration if upstream adopts the same API; adapt or remove it
only if upstream supplies an equivalent automatic capability.
Related upstream reports: [#2166](https://github.com/TanStack/db/issues/2166) and
[the current leading-column strategy](https://github.com/TanStack/db/pull/1893).
Upstream reports: [React synchronous readiness #2396](https://github.com/TanStack/db/issues/2396),
[React initial acquisition failures #2397](https://github.com/TanStack/db/issues/2397),
and [exact ordered prefixes #2398](https://github.com/TanStack/db/issues/2398).

No Base UI dependency patch is active.

## Effect TypeScript/Oxlint tooling

The root `prepare` script also runs `effect-tsgo patch --oxlint`, supplied by
`@effect/tsgo@0.53.4`. This patches the installed native TypeScript and Oxlint
toolchain to provide Effect diagnostics. It is a vendor-provided development
tooling patch, not a local pnpm patch file or application runtime change. Effect
lint presets are configured through `@party-stack/build-config/mixins/effect`.

## Fragment runtime compatibility adapter

`packages/db-fragments/src/runtime.ts` wraps the include materializer for individual
fragment queries and reads internal parent-correlation metadata. This lets
`useListFragment` create an independently paginated root query over the original
sources while TanStack lacks child-collection window controls. It does not modify
the global runtime or installed dependency files, but it is coupled to the pinned
DB RC's internals. It reads an include route's fields by the route's shape, since
published DB builds shorten their names (rc.1.8 calls the correlation key `B`), and
builds include wrappers with its own runtime, since DB registers a wrapper's runtime
when it constructs it. Unlike workspace pnpm patches, this adapter ships in
`@party-stack/db-fragments`; it should be replaced when native child pagination
provides the same behavior.
