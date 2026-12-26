# Sharing a PostgreSQL replication slot

Use the built-in journal for ordinary deployments. The experimental PostgreSQL adapter
requires a dedicated pgoutput slot and publication. Direct mode peeks at retained WAL on
every pull. Shared mode runs a bounded consumer per slot and readers page through an
indexed PostgreSQL replay table. The mode and log identity are part of each authority's
durable binding. Changing them requires a new coordinated snapshot.

## Operator and reader

Use [logical decoding](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)
on a disposable PostgreSQL 18 cluster for evaluation. Provision a publication with inserts,
updates and deletes for the full generic rows table and every versioned object relation,
including the target of a migration before activation. For shared mode use
`REPLICA IDENTITY FULL` on these tables. It allows an updated row to recover unchanged
TOAST fields from the previous tuple. Keep row filters, column lists, the replay tables
and unrelated tables out of this publication. Do not truncate a captured relation.

```ts
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import {
    makePostgresCapture,
    makePostgresReplicationManager,
} from "@party-stack/sql-ontology-storage/postgres-capture";
import { Effect } from "effect";

const log = { prefix: "app", publication: "app_objects", slot: "app_feed" };

// Run in one supervised worker, with a privileged SqlClient.
const serve = Effect.gen(function* () {
    const manager = yield* makePostgresReplicationManager({ ...log, maxCommits: 10_000 });
    yield* manager.run;
});

// Run in each serving process after operator initialization. Use the same
// SqlClient for capture and the Runtime's Tables service.
const bind = Effect.gen(function* () {
    const capture = yield* makePostgresCapture({ ...log, mode: "shared" });
    return yield* makeOwnedBackend({ namespace: tenantId, module, store: { capture } });
});
```

A scoped worker can run `manager.run` or a scheduler can drive `manager.step` once
per wake. Do not run the manager inside another transaction. The reader works without
slot consumption privileges. It needs read access to the replay tables and publication
metadata and permission to tag commits via `pg_logical_emit_message`. Only trusted
infrastructure should have database access to this log. Bind ordinary users through
their authorized backend. The replay table contains private row values.

The operator needs replication privileges, slot access and permission to create tables.
Keep one schema, search path, prefix, publication and retention configuration across
instances. Setup creates `party_stack_replay_slots` and `<prefix>_replay_commits`.
One slot can cover many tenant namespaces. Do not share the slot with any other
consumer, substitute a new slot with the same name or delete its checkpoint.

## Delivery and recovery

1. An authority publishes the previous revision, commit revision, operation ID and final
   ordered keys as a transactional logical message. PostgreSQL supplies the values.
   Rolled-back writes produce no commits. Only tagged final rows enter the replay log.
2. The worker serializes each pass under a PostgreSQL advisory transaction lock. One
   [peek](https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-REPLICATION)
   reads to a flushed WAL boundary or a target message count (default 2,048).
   PostgreSQL finishes the current transaction. One large transaction can exceed
   this target. The manager validates each stream's revision chain. It stores the
   touched batches, retires old entries and saves the last complete transaction's
   [end LSN](https://www.postgresql.org/docs/18/protocol-logicalrep-message-formats.html)
   together under synchronous commit.
3. A second transaction takes the same lock, reads the durable checkpoint and advances
   the slot to that position. A rollback before the first commit leaves the slot
   unchanged. A crash before acknowledgement leaves a readable batch. Restart
   acknowledges it before decoding more WAL. An externally advanced position stops the
   manager. Idle passes clear unrelated WAL after 16 MiB of accumulation.
4. Each reader stays inside its own Tables snapshot. It reads only its stream,
   generation and requested revision range. Temporary lag is retryable. A lost
   link in retained history requires a fresh snapshot. A pull never advances a slot.
   The retention window counts actual commits, including across sequence gaps.

## Operational limits

- `manager.status` reports the durable checkpoint, confirmed position, approximate
  database-wide lag in bytes and retained WAL bytes. The default idle poll is 250 ms.
  Supervise the worker, retry transient failures and alert on increasing lag and
  storage. Slot retention during downtime remains the operator's responsibility.
  Provision the database's WAL budget independently from application replay history.
- `maxCommits` bounds entries per source and physical generation on each new commit.
  The authority can expire its published history sooner. A count cannot bound bytes.
  Drain or explicitly retire obsolete generations and decommissioned namespaces under
  an operator-controlled plan. Stopping a worker never drops a slot or deletes history.
- The manager polls via SQL, materializes whole transactions, and writes replay data
  back to PostgreSQL. It has no separate read replica, snapshot backup service or
  automatic cross-database failover. Direct SQL writes without authority tags are
  outside the capture contract. Coordinate publication, identity and schema changes
  before enabling writes. Rebuild from a trusted snapshot after loss of the slot or log.
- The [integration tests](src/postgres.test.ts) cover disconnects, a forced rollback,
  a lost checkpoint reply, a competing worker, unchanged TOAST values, tenant
  isolation, lag, pruning, interrupted workers and comparison with journal replay.
  A two-namespace test reuses a key and operation ID on the same slot. One namespace
  upgrades to a different physical layout while the other keeps writing. An incomplete
  publication blocks activation. After the operator adds the target with full replica
  identity, a new controller and manager resume work. Each reader sees its own rows.
  This exercises data routing inside the authority. Enforce tenant access and
  placement fencing separately in the host.
