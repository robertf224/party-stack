# Daybreak

A local desktop experiment built from Party Stack ontologies. A React shell runs
Issues, Documents, Music and Field Guide. The server renders the public catalog, and browser
replicas keep installed releases, chosen data and pending edits available offline.

## Try it

Run these from the workspace root with Node 24 and the workspace dependencies installed.

```sh
vp run -t @party-stack/desktop#build
vp run @party-stack/desktop#dev
```

Open the printed loopback URL in Chromium. The default is
[http://127.0.0.1:4317](http://127.0.0.1:4317). Keep the same origin when reopening.
The process uses a single demo visitor and a local SQLite directory in
`apps/desktop/temp/daybreak`. Use `DAYBREAK_DATA` to choose another directory and
`PORT` to choose another port.

1. Install Issues and Documents. Each has a private replica by default.
   To share pending edits and cached rows, opt both into Writers during installation.
2. Open a linked document from Issues. Start a discussion, then open a second
   document. Each discussion has its own ontology reference.
3. In App Library, manage Documents and update to v2. Its package adds a reading
   view. Restore v1 to remove it.
4. Install Music and save one of the synthetic soundscapes. The other tracks
   retain their metadata. Disconnect, save a document edit, close the browser
   and reopen the same URL. Check the edit and play the downloaded track.
5. Reconnect to send the edit. Open the page in a fresh browser profile to see
   the committed result independently of the original outbox. Alternatively,
   review and explicitly discard a pending edit before uninstalling its last app.
6. Install Field Guide and update to v2 while online. Add a sound to the
   listening journal. Open Replica inspector to watch the requests. Reopen
   offline and add a second sound. Close and reopen the app to check the
   pending entry. Reconnect with the frame closed to let the shell sync it.

## How it fits together

- [model.ts](src/model.ts) defines the catalog, workspace, discussion and device
  ontologies. [cloud.ts](src/cloud.ts) deploys them and seeds synthetic fixtures.
- [page.tsx](src/page.tsx) collects public query snapshots during one React server
  render. The client replaces each answer with live data from its own replica.
  [offline.js](public/offline.js) caches only the static shell.
- [desktop.ts](src/desktop.ts) reconciles device choices to [query pins](src/retain.ts).
  A [subscription](../../packages/ontology-subscriptions) activates a requested release
  only after package verification and data acquisition. The old release stays
  active during download, even after restarting offline.
  Pins own demand independently even when apps share a replica. The publisher,
  host and installation must all agree on sharing. Music joins workspace tracks
  with device download choices through a named `EXISTS` query. The planner
  sends selected keys to the workspace. The previous successful selection
  stays available until its replacement is ready.
- [artifact.ts](src/artifact.ts) verifies downloaded packages against the catalog
  checksum and the known renderer contract. [surface.ts](src/surface.ts) binds
  document fields to a small view tree. Each entry lists supported runtime
  contracts in priority order. An unknown contract is skipped. A malformed
  payload for a recognized renderer blocks activation.

- [The publisher](src/publisher.ts) receives a ZIP attachment through `stage`.
  The `publishWeb` action expands it outside the transaction. A short transaction
  publishes the file records and release together. Retrying the same release
  returns its digest. A different manifest requires a new version. The public
  projection omits the original ZIP and both actions.
- [File storage](src/parts.ts) reuses bytes by SHA-256 within each app.
  Files over 1 MiB use content-defined chunks so an insertion can leave later
  pieces unchanged. Each installed pin requests exactly the manifest and
  assets for its release. The shell checks the reconstructed file digests.
  Activation replaces the complete frame. Keep durable state on the replica
  if it needs to survive an upgrade.
- Open `/api/apps/guide@2` directly to try [immutable file routes](src/publicApps.ts).
  The public page has an opaque origin and no journal access. The service
  worker caches only the shell. The catalog supplies downloaded releases.
- Field Guide v1 renders static HTML with scripts disabled. The
  [v2 app](src/journalApp.ts) runs in an opaque-origin iframe. The
  [shell](src/web.tsx) connects its memory replica to a separate, persistent
  journal replica through the [web app SDK](../../packages/web-apps).
  It has no workspace grant. The shell keeps v2 installed while edits await sync.

This example trusts its built-in renderers and the local catalog. The checksum
checks byte integrity. It does not authenticate an external publisher. Give
apps access only to data you trust their code to handle. Run one shell per
storage profile. The demo uses local HTTP, a fixed visitor and public sample data.

## SwiftUI reader

On macOS with Xcode, run `sh scripts/build-reader.sh` from `apps/desktop` after the
workspace build. It prepares `temp/reader/DaybreakReader.app` for the iOS simulator.
The [fixture](scripts/reader-fixture.ts) gets the real Documents v2 release
and a document over the public API. The [Swift reader](ios/Reading.swift)
checks the digest. The build also runs a two-way test. A TypeScript replica
feeds the [reader binding](src/reader.ts) from one live document query. A
headless copy of the Swift renderer requests an edit. The binding enqueues
the typed action, compares Swift and TypeScript rendering on the next update,
and checks the committed value. The simulator app embeds the initial sample
for offline viewing. Use the picker to compare the
iOS-specific presentation with the same portable tree rendered on the web.

## Tests

```sh
vp run @party-stack/desktop#test
vp run @party-stack/desktop#e2e
```

The browser task needs Playwright Chromium. Install it once with
`pnpm --filter @party-stack/desktop exec playwright install chromium` if needed.
It starts a temporary server and browser profiles, closes them, and removes their
data. Set `CAPTURE` to an existing directory to keep screenshots.

The [workflow test](src/workflows.test.ts) uses the same installation example
with a manual request and a batch of 35 requests from one query. A cold host
resumes the pending runs after one shared approval. It uses SQLite by default,
or PostgreSQL when `PARTY_STACK_TEST_POSTGRES_URL` is set as described below.

The [storage experiment](src/storage.test.ts) is separate from the desktop UI.
It composes two owned modules. The default store holds projects and the named
analytics store holds telemetry with change history disabled. By
default it runs with SQLite and DuckDB. To exercise PostgreSQL and DuckLake
locally, set `PARTY_STACK_TEST_POSTGRES_URL` to a disposable test database with
permission to provision roles and schemas and `DAYBREAK_DUCKLAKE` to the path of a
signed DuckLake extension matching the installed DuckDB build. Then run
`vp test run src/storage.test.ts` inside this directory. The test writes local
Parquet data under a temporary directory and verifies it again after reattaching.
Each backend owns its writes. The query makes no cross-database snapshot guarantee.

## Deadline benchmark

```sh
DRIVER=sqlite ROWS=100000 vp run @party-stack/desktop#deadlines
DRIVER=sqlite ROWS=100000 SNAPSHOT=1 vp run @party-stack/desktop#deadlines
```

The first invocation uses a projected primary key. The second forces full
reads with a key function. The benchmark seeds synthetic tasks, measures the
first scan separately and checks seven updates plus a duplicate wake. Update
time includes committing the change, manually delivering the wake, invoking
a local test handler and saving its acknowledgement. The timer and external
network latency are excluded. Choose `memory`, `sqlite` or `postgres`. The
Postgres case requires the disposable test database described above and
creates a temporary role and schema.
