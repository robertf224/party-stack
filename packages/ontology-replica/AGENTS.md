# ontology-replica agent notes

Read the code a claim depends on before acting on it. `engine.ts` is large, and a name
found by search is rarely the whole story: check the table definitions and every writer of
the state involved. Each fact below cites where to verify it.

## Encrypted action parameters

`service.ts` exposes `encrypt` from `decrypt.ts`. Only the authority seals inputs. A replica never queues an encryption request, stores its plaintext, or consults the decrypted-property cache to satisfy it. Keep parameter handles opaque through retries. See `decrypt.test.ts` and `../ontology/src/hostedConnect.test.ts`.

## Sync model

- **Base and overlay.** Each object type has a `base` table (confirmed upstream rows) and
  an overlay of predicted overrides (`views`, built with `overlay(base, …)`). Readers see
  base plus overlay; `confirmed` reads see base only.
- **Outbox and prediction.** Each pending action is an `outbox` row (`PendingAction`).
  `replay` runs the action's `execute` against visible state, stages its writes, and
  records every row it read or wrote in `actionRows` and every query it read in
  `actionQueries` (subsets it read through `loadSubset`). Cache GC protects those rows
  and every row matching those queries, and a source-fed replica asks its source to
  deliver them (`requestedView`), so a replay always finds its inputs.
- **Rebase.** `rebase` clears every overlay and replays all pending actions in sequence
  order until the first `blocked` one. It runs after every base write (installs, watch
  changes, confirmations), so predictions are always recomputed over the current base.
- **Outbox lifecycle.** `queued` → `sending` (claimed, `applyAction` in flight) →
  receipt saved (`acknowledged` with `receipt.outcome === "committed"`) → `confirmReceipts`
  reads back the affected rows, then in one transaction writes them to base, deletes the
  outbox entry and rebases. A failed dispatch goes back to `queued` (with
  `failureOutcome: "unknown"` when it may have committed) or to `blocked`. A dispatch
  that outlasts its timeout (the action's `timeoutMs`, else `outbox.timeoutMs`) fails as an unknown outcome. The queue sends
  no new work past a `blocked` action. A confirmed wait behind it fails and leaves the action
  queued. The owner supplies the blocker in `pendingForView` because sequence numbers are
  local to each queue. A selected view omitting the blocker carries only a boolean.
- **Independent dispatch.** `outbox.maxConcurrentActions` defaults to one. A group requires
  a complete backend declaration of `access` and idempotency. Include local
  predictions. Reads may overlap, writes conflict with both reads and writes. A predicate reserves its entire
  object type, even if it matched nothing. Attachments, unproven actions, ordered
  parent sessions and discard-all stay serial. Claim the group atomically. Save
  each receipt separately and immediately. A failure may stop new work, but an
  already admitted sibling still resolves its own outcome. After a restart, retry
  unknown attempts before installing any response. One snapshot read-back can
  contain the entire group, so remove all corresponding predictions together.
- **Committed delivery.** A receipt read-back advances the local selection generation.
  An older frame cannot overwrite the result. Reopen with `resume.refresh` to
  recapture uninstalled changes against the same installed baseline. A speculative
  parent settles action identities directly within its own frame.
- **The double-apply hazard.** A prediction must never be replayed over a base that
  already contains its commit. That is possible while an action is `sending`, committed
  but unconfirmed, or queued to retry after an attempt whose outcome is unknown (a
  deduplicating backend retries instead of blocking). `unsettled` names those states:
  installs are fenced while any action is unsettled (`installUnlessUnsettled`), serial
  and journal passes step aside, and `applyWatchChanges` holds changes. Detached passes
  do not step aside: their fetches may start during a dispatch because the install is
  what the fence checks, under `gate`. A blocked action is not replayed, and neither is
  anything behind it; rebase labels them `dropped`.
- **Unknown outcomes.** An attempt that may have committed and will not be retried has
  no receipt to read back, so `revalidateAfterUnknownOutcome` marks every age-based
  confirmation due, as an incomplete receipt does: demanded subsets reload now, stored
  ones on their next demand.
- **Delivery holds demand; views change in place.** A delivery subscription
  (`subscribeClient`, `subscribeSelection`) holds its selection's demand, one lease per
  subset, and a released demand cancels its in-flight load. A child changes its view with
  `updateParentView` → `source.updateView` → `updateClientView`: the owner acquires the
  added subsets before releasing removed ones, and the same stream delivers the change, so
  loads both views select keep running. Frames already captured for the previous view
  still arrive; `checkDelivery` installs those from `parentDeliveryFloor` on as views the
  stream passed through. A view sent before its subscription opens (over RPC the stream
  opens a round trip later) is kept and applied when it does. A source without
  `updateView` makes the child subscribe again; `demand.idleRetentionMs` (5 seconds by
  default for live replicas) keeps released demand across that gap. It also spans a restart:
  released remote demand keeps its `roots` row with `releasedAt`, and a delivery-fed replica
  that opens within the window holds that demand idle again before it subscribes, so it resumes
  with the same view. Released rows select and protect nothing, and collection prunes them once
  the window passes. The window applies only to a
  subset the replica holds a confirmation of in stored `coverage` (`retainIdle` in
  `makeDemandCache`): a released subset that never loaded is invalidated at once, which cancels
  its fetch. Stored coverage, not the in-memory `installed` counter, decides, so a restarted
  replica keeps its previous run's loaded view. A closed delivery subscription is treated like a
  disconnect: its loaded subsets keep the window, unfinished fetches are cancelled. Opening
  the new subscription before closing the old does not work: both would resume the same
  `streamId`, and the delivery manager allows one producer per stream.
- **`syncSubset` returns when its subset is released.** It waits for a demanded subset and
  holds no demand itself. When the subset stops being demanded it returns: a replica that
  loads for itself through `demand.released`, a delivery-fed child by checking `demands` in
  `waitForDelivery`.
- **Coverage.** A `coverage` row records that a subset was loaded completely, when
  (`updatedAt`, taken when the fetch returned), and whether it is `invalidated` or due
  (`revalidate`). In memory, each type has a coverage generation and each demand a
  revision. A fetch that sees either change while in flight installs its rows but records
  its coverage as invalidated.
  A complete window with fewer rows than its limit also proves its whole filter
  (`shortWindowFilter`), recorded both when a window loads (`prepareSnapshotIn`) and when a
  child installs a delivered window (counting its local matches). Children find those
  derived proofs through `coverageFor`, so a live query's follow-up reads stay local.
  A healthy leading page whose limit exceeds the known row count also maintains that
  filter. On release, `releaseWatch` invalidates the page and filter together unless
  another live watch maintains the proof. Cursor, offset and full pages cannot do this.
  Exact changes can fill an initially short page. `settleShortWindows` then records
  its boundary and retires the whole-filter proof unless a wider watch maintains it.
  When the unlimited reader leaves, check the remaining pages against the current base
  since their watches may have opened after additions to the initial snapshot.
- **Full windows.** A source may answer an ordered, limited subset with only that window, so
  the rows after it are not in the cache. Its coverage row records where the loaded rows ended
  (`windowEnd`: the last row's order values and key). The window stays proven while the cache
  holds as many rows at or before that point as its limit: a row entering the window arrives
  through a watch or another load, but when one leaves (changed, removed, or kept out of an
  install by a newer write) the row that takes its place was never fetched. `settleWindows`
  checks this in every transaction that changes or removes base rows (installs, read-backs,
  watch changes), marks a window that no longer holds invalid and bumps its demand's
  revision, so it loads again. A window is requested with a few rows of headroom after it
  (`demand.windowHeadroom`), so `windowEnd` lies that many rows past the limit and that many
  rows can leave before a reload. A window that loads repairs by identity only the cached
  rows its order places at or before `windowEnd` that the source did not return (they would
  sort into the local window), not every cached row its filter matches. A journal source's
  windows are tied to their cursor instead, and a lookup by primary key is not a window.
- **Growing windows.** When a larger window has the same filter, order and starting cursor as
  a fresh window, `planWindow` fetches only the rows after `windowEnd`. The install rechecks the
  original coverage. If the type changed during the fetch, `continues` verifies the retained
  keys and checks that every other cached row in range was read by this load or is newer.
  A failed check or a short suffix triggers one read of the whole window (`retryWindow`).
  A row that moved ahead of the cursor between reads can be missing from both. Before marking
  the filter complete, the replica must confirm the end with a single read. A full suffix keeps
  the original confirmation time, so the next watch or refresh can fill any gap without
  extending the stale period. See `staleCoverage/windows.oracle.test.ts`.
- **Fetch stamps.** Loads outside the gate install in any order, so each fetch takes a
  sequence number when it starts and each base row remembers the newest fetch or watch
  change that wrote it (`rowFetches`). An install skips rows that a later fetch wrote.
  Receipt read-backs are fetches too.

- **Backend defects.** `guardBackend` turns a throwing backend request into an
  `Internal` failure (an unknown outcome for `applyAction`); `superviseWatch` does the
  same for subscriptions. Engine code can then treat every backend problem as a typed
  failure.

## Locks

- **`gate`** (`Semaphore(1)`) serializes base writes: installs, watch changes, outbox
  recovery and drain, and every pass under `scheduling: "serial"`.
- **The outbox holds `gate` while it dispatches and confirms a group** (network
  included), so no install ever sees this session's action `sending`. Without detached
  loads the worker holds it for a whole `drainOutbox`, every queued action in a row.
  With detached loads, `drainInTurns` takes it one group at a time, and before each
  turn it waits for the installs already queued (`withInstallGate` /
  `afterWaitingInstalls`). The background worker and every explicit `syncOnce` can
  drain at once, so `drainTurn` keeps all but one drainer off `gate`; otherwise
  drainers queued earlier take every release and installs wait for each of them.
- **Readers of a detached load return once it settles** (installed rows, reused
  another load, or stepped aside). Only a load cancelled before any of these hands its
  readers to its replacement. Following replacements unconditionally lets a reader
  chase an endless series of loads that polls keep superseding.
- **Receipts drive the double-apply argument.** `ActionReceipt.affected` is complete
  unless `affectedComplete` is false (`ontology-backend/src/index.ts`). The read-back
  fetches start after the commit, so their fetch stamps win over any snapshot that
  started earlier. A fixture whose receipt omits rows it changed breaks that argument
  and tests nothing real.
- **`passGate`** serializes pass planning for detached loads. It is never held while a
  load fetches.
- **Request capacity** belongs to the upstream binding. Finite reads and outbox
  dispatches share its permits. Acquire outside the send timeout and release before
  taking the install gate. A watch or live subscription must never hold a permit
  across its lifetime. Demand can impose a smaller per-replica load limit.
- **Effect's `Semaphore` is not FIFO.** `release` wakes waiters on a scheduled task, so a
  fiber that releases and immediately takes again keeps the permit. Releasing a lock in a
  loop does not by itself let a waiter in.

## Scheduling and its tests

Backends without a change journal load outside the sync gate: concurrent fetches, per-row
fetch stamps, an install fence for unsettled actions. A private `scheduling: "serial"`
option keeps the old fully gated path as a reference.

`src/staleCoverage/` checks this against the source's own version history: the shared
scenarios and runner live in `oracle.ts`, and the properties are split across test files so
Vitest can run them in parallel.
When you change loads, installs, coverage or the outbox, extend it rather than adding only
example tests:

- **Safety properties** (freshness bound, monotonic row versions, no action shown twice,
  convergence) run under both schedulings. Serial is the reference: a scenario that fails
  only under the default scheduling is a bug in the new path.
- **Progress properties** run with fetch latency in clock time, so polls, edits and
  `revalidate()` land mid-fetch, and require every read to finish within a deadline
  while that interference continues. Serial is excluded there: its queued passes each
  reload every invalidated demand in turn, which is slow by design.
- Each safety property needs a matching progress property. Holds released all at once,
  followed by a convergence check, cannot detect a load that restarts forever.
- Interference sources the oracle models today: source edits, clock jumps, poll ticks,
  held or slow fetches (latency in clock time, or resumed one at a time), held or slow
  dispatches, lost read-backs, `revalidate()`, `invalidate()`, explicit and background
  passes, a steady stream of edits, consumers leaving and returning, cache collection,
  retryable, terminal and crashing (defect) fetches, dispatches that commit and then
  crash, time out or never answer (with and without a deduplicating backend), and restarts on the same storage with the
  device clock corrected forwards or backwards. Every enqueued action is awaited: a
  wait at or behind a blocked action must end within one step, and every wait must
  settle once everything is released. Deadlines for progress scale with every wait a load can legitimately incur
  (fetch latency and an action's turn), so they flag starvation rather than slowness.
- Definition changes have their own oracle, `src/definitionChange.oracle.test.ts`: the source
  changes its definition (a property changes type, a property or object type comes or goes,
  display text changes) while edits, queued actions, held dispatches, reads and downloads
  continue. The app restarts under its old definition or the source's, and adopts a new one
  either by resetting when it opens (`onDefinitionChange: "reset"`) or only through a catalog
  rebuild (opening with `"error"`). It checks that opening never fails, served rows always fit
  the replica's definition and include rows the source always has, every queued action reaches
  the source exactly once, and reads and downloads converge; a second property keeps changing
  the definition and requires each read and action to finish before the next change. A
  terminal load failure stays on its demand until revalidated or restarted, so later reads of
  that subset may replay it. Run its oracle tests with a held partition runtime: a memory
  runtime nobody holds is discarded on restart. Extend it when you change resets, rebuilds or
  definition handling.
- The oracle judges freshness by the source's clock; the replica runs on a device
  clock that a restart may find corrected. Coverage ages are wall-clock differences, so
  the replica detects a backward correction (`currentTime`) and invalidates every
  age-based confirmation from before it.
- Check that an oracle can fail before trusting a pass: a mutation that survives may
  mean the generator never reaches the case (add a focused generator or an example) or
  that the oracle accepts too much (for example, a state that held for zero time).
- To debug a failing property, print a per-step trace (demand `installed`/`revision`,
  load registry phases, outbox states) only for runs that fail, and reproduce the shrunk
  scenario alone. Aggregate logs mix runs with different settings and mislead.
- Add a new interference source as a scenario operation or dimension, then mutation-check
  the invariant it exercises: temporarily break the guarded code and confirm a property
  fails. Keep a targeted example for any case the generators reach only rarely.
