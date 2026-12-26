# Large Ontology definitions

## Status

Partly implemented. Applications can still scope dynamic definitions with `select`.
The original measurements and proposals below describe the starting point.
Use [the public seed package](../../packages/ontology-seed/README.md#replay-a-query-on-an-isolated-backend)
to reproduce the workloads with synthetic data or an application's own definition.

### December 20 update

- Replicas validate and sort the definition once for both signatures. The
  complete definition stays in the cache header for compatibility checks and
  migrations. Delivery cursors, acknowledgements and action sequences use
  a separate row. A reset replaces that row and invalidates old checkpoints.
  Metadata is still loaded and compiled when opening a dynamic definition.
- Primary keys are enforced on writes. Small key filters can read candidates
  by row key. Secondary indexes are built on demand. PostgreSQL pre-registers
  table versions in one batch so concurrent first writes can proceed.
- The owned storage service validates its definition against a transactional
  change token. Point reads no longer decode the entire stored model on
  every transaction with a tracking driver. Custom drivers can still read
  the full stamp. Endpoint lookup hashes the route, kind and caller and
  compares all settings on a match.

For a local Node and SQLite run at 1,200 types (seed 42), first open took
1.87 s and reopen took 0.96 s, down from 2.65 s and 1.46 s respectively
(medians of three runs, time to a usable view). The median of nine repeated
point queries on 50 rows took 0.41 ms after adding change tracking, down
from 3.69 ms. These timings are specific to the desktop harness. The
phone measurements below still need a new device run.

Remaining work includes loading only the metadata reachable from a query,
avoiding a full catalog pass on restart, and reducing refresh traffic. Any
per-type validation must account for transitive dependencies and changes to
access policy. Keep a full definition available to migrations.

## BLUF

A replica's open does work in proportion to its whole definition, even when the app uses a
handful of its types. With a ~1,200-object-type Ontology on a phone (Hermes, iPhone simulator,
warm launch) that is most of the ~36 s before the first screen of data: compiling the
definition from metadata, signing it, setting up every type, and refreshing every type's
metadata over the network. Each of these can be made per type, so that an unused type costs
close to nothing. The work splits into four parts that can land separately:

1. **Per-type definition identity**: hash and compare each object type on its own, when it is
   first used, instead of signing the whole definition on every open.
2. **Lazy per-type setup in the engine**: compile a type's schemas, check its index and clear
   its overlay the first time something uses it.
3. **Definitions that grow with use**: compile only the types something has asked for, and add
   types as they are asked for (needs an API; see "Open questions").
4. **Metadata that does not block on age**: serve cached metadata at any age while it
   revalidates, and refresh only what changed.

## Where the time goes

Measured on an unscoped replica of an Ontology with about 1,200 object types and 1,900 action
types (iPhone 17 Pro simulator, Hermes, dev build, warm launch, after the quick wins below):

| Phase                                                                                        | Time                                | Proportional to |
| -------------------------------------------------------------------------------------------- | ----------------------------------- | --------------- |
| Compile the definition from cached metadata (`Metadata.pull`)                                | 8.0 s                               | every type      |
| Sign the definition twice (`definitionSignature`, `contractSignature`)                       | 4.2 s                               | every type      |
| Check every type's primary-key index in the in-memory child view                             | 0.7 s                               | every type      |
| Compile every type's schemas                                                                 | 0.6 s                               | every type      |
| Install refreshed metadata when it lands (two writes, blocking the thread)                   | 2.5 s, 3.9 s                        | every type      |
| Refresh metadata over the network (object types, query functions, value types, action types) | 31 s, 16 s, 11 s, 9 s (in parallel) | every type      |

Opening a replica of one screen's types (a `select` of a few object and action types) took
under 10 s to the first screen of data, cold, on the same device.

## Done on the way

- The platform SHA-256 digest is used for inputs up to 64 MiB (was 8 MiB): the definition hash
  went from 12.3 s to 0.1 s.
- No rebase at open when no action is pending, and primary-key indexes are ensured only for
  types not recorded as indexed.
- A definition change resets only object types that reach a changed named value type, so a
  definition can gain or lose types and keep the others' rows.

## 1. Per-type definition identity

Today a replica stores its whole definition (`head.signature`, the serialized IR) and compares
it, and a whole-definition contract hash identifies the definition to its children
(`DeliveryMetadata.schemaHash`). Both are computed on every open over every type.

Proposal: store a hash per object type (its properties plus the named value types they reach,
as `planDefinitionReset` already scopes them) and one for the shared contract (context, policy
and the value types the context reaches). A type's hash is computed and compared when the type
is first used; a changed hash resets that type then. Deliveries carry the hashes of the types
they hold, so a child checks only those.

The dependency to keep right is the value-type closure: a type depends on every named value
type its properties reach, transitively. Action, link and query-function types do not affect
cached rows and need no hash for resets.

## 2. Lazy per-type setup

The engine builds a codec, base and overlay table handles and an overlay view for every object
type at open, compiles every type's schemas (`compileEffectSchemas` over the whole IR), and the
first rebase after open cleared every overlay. Proposal: a type's setup runs on its first use,
inside the transaction that uses it: compile its schema, ensure its index, compare its hash
(part 1) and clear a stale overlay. Loops over every type (usage, garbage collection, resets,
snapshot export) iterate the types that are set up, plus, where needed, types with stored rows
(one storage query).

Idle types do not need tracking: a type with no demand, pin or outbox entry can drop its
in-memory setup, and its rows age out under the existing object-cache policy.

## 3. Definitions that grow with use

Parts 1 and 2 cannot avoid compiling the definition, which happens before the engine exists
and needs every type's metadata. Only a smaller definition avoids it. Options:

- **A changing selection**: a dynamic definition's `select` may change at runtime (a
  `SubscriptionRef`), and a stored, grow-only selection adds the types an app asks for. The
  definition is read again and the replica reopens with only changed types reset (already the
  case). Works in-process; an app across a worker or network boundary needs the next option.
- **Asking through the route**: a client asks a route to include definitions (a new RPC), and a
  hook suspends until the definition has them.
- **Automatic**: a route includes a type the first time a client opens a collection for it.
  Clients need type names from metadata, and the protocol must carry demand for types the
  definition does not have yet.

Offline use needs the types of downloads, pins and queued actions included when they are made.

## 4. Metadata that does not block on age

Metadata rarely changes, but a meta replica follows the data's freshness rules: fresh for one
minute, served stale for ten, then readers wait for a refresh. A screen opened the next day
waits for every metadata type to reload over the network. Proposal: serve cached metadata at
any age while it revalidates (a request that fails with `SchemaMismatch` already triggers a
revalidation), and check a cheap ontology version before refetching whole metadata types.

## Open questions

- Which way an app asks for definitions (part 3).
- Whether children keep receiving a whole definition or receive per-type parts.
- Pruning a grown selection (types unused for a while).
