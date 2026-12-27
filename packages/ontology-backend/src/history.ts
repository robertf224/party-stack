import { and, field, lte, or } from "@party-stack/ontology-storage";
import { configurationError } from "@party-stack/ontology-storage/driver";
import { Table, gt } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Schema } from "effect";
import { BackendCommitSchema, BackendError } from "./index.js";
import type { BackendCommit, ObjectChange } from "./index.js";
import type { Key, StorageModel, StoreCapture } from "@party-stack/ontology-storage";
import type { UpgradeCapture } from "@party-stack/ontology-storage/module";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const CursorSchema = Schema.fromJsonString(
    Schema.Struct({
        source: Schema.String,
        revision: Schema.Int,
        generation: Schema.optional(Schema.Int),
    })
);
const JournalSchema = Schema.Struct({
    revision: Schema.Int,
    commit: BackendCommitSchema,
    committedAt: Schema.Finite,
});
interface Entry {
    revision: number;
    commit: BackendCommit;
    committedAt: number;
}
interface Head {
    revision: number;
    source: string;
    journalFloor?: number;
    generation?: number;
    capture?: string;
    watchOnly?: true;
    /** Private physical retention. Public cursors still honor the configured bounds. */
    retained?: { operationId: string; after: number };
}
const fault = (kind: BackendError["kind"], message: string) =>
    new BackendError({ operation: "changes", kind, message, retryable: false });
const expired = () =>
    fault("HistoryExpired", "Requested changes are unavailable. Acquire a fresh coordinated snapshot.");

interface HistoryBinding {
    readonly model: StorageModel;
    readonly generation: number;
    readonly tables: TablesService;
    readonly capture?: StoreCapture;
}

const heads = (namespace: string) =>
    Table.make<Head>({ name: JSON.stringify(["backend", namespace, "metadata"]) });

const resolveCapture = Effect.fnUntraced(function* (
    options: HistoryBinding,
    installed: Head | undefined,
    source: string
) {
    const { model, generation } = options;
    // A previously opened journal stays a journal, including on installations
    // created before driver identity was recorded. Never mix histories.
    const capture =
        options.capture && (!installed || installed.capture !== undefined)
            ? yield* options.capture({ source, model, generation })
            : undefined;
    if ((installed?.capture && installed.capture !== capture?.id) || (capture && !capture.id))
        return yield* fault(
            "InvalidConfiguration",
            "The configured change log is unavailable or has changed identity."
        );
    return capture;
});

/** Run once inside the same transaction that checks the active model. Subsequent
 * calls join the caller's read or write transaction. One source, one atomically
 * published log, one position for receipts, snapshots and selected views. */
export const openHistory = Effect.fnUntraced(function* (
    options: HistoryBinding & {
        readonly maxCommits: number;
        readonly maxAgeMs?: number;
    }
) {
    const { model, generation, tables, maxCommits, maxAgeMs } = options;
    const namespace = model.namespace;
    const metadata = heads(namespace);
    const installed = yield* tables.get(metadata, "head");
    const source = installed?.source ?? `${namespace}:${crypto.randomUUID()}`;
    // Never let a restart silently punch a hole in an existing feed, or
    // resume a cursor from before changes were no longer being recorded.
    const watchOnly = maxCommits === 0;
    if (installed && !!installed.watchOnly !== watchOnly)
        return yield* fault("InvalidConfiguration", "Cannot change history mode for an existing source.");
    // A platform can offer capture for every instance. A watch-only instance
    // never asks the driver to allocate a stream, slot or journal.
    const capture = watchOnly ? undefined : yield* resolveCapture(options, installed, source);
    const journal = Table.make<Entry>({
        name: JSON.stringify(["backend", namespace, "journal"]),
        codec: {
            encode: Schema.encodeSync(JournalSchema),
            decode: (value) => Schema.decodeUnknownSync(JournalSchema)(value) as Entry,
        },
    });
    if (!capture && !watchOnly) {
        yield* tables.ensureIndex(journal, { name: "revision", field: field("revision"), unique: true });
        yield* tables.ensureIndex(journal, { name: "committedAt", field: field("committedAt") });
    }
    const cursor = (revision: number) =>
        JSON.stringify({ source, revision, ...(generation && { generation }) });
    const parseCursor = Effect.fnUntraced(function* (encoded: string | undefined, current: number) {
        if (encoded === undefined) return 0;
        const parsed = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(CursorSchema)(encoded),
            catch: expired,
        });
        if (parsed.source !== source)
            return yield* fault("SourceMismatch", "Change cursor belongs to a different source.");
        if (
            (parsed.generation ?? 0) !== generation ||
            !Number.isSafeInteger(parsed.revision) ||
            parsed.revision < 0 ||
            parsed.revision > current
        )
            return yield* expired();
        return parsed.revision;
    });
    // The journal derives its head from committed entries. Independent writers
    // need not update one shared MVCC row. A native log records a small watermark
    // transactionally so a database snapshot can always name its exact position.
    const current = Effect.gen(function* () {
        const last =
            capture || watchOnly
                ? []
                : yield* tables.query(journal, {
                      orderBy: [{ field: field("revision"), direction: "desc" }],
                      limit: 1,
                  });
        return Math.max(last[0]?.value.revision ?? 0, (yield* tables.get(metadata, "head"))?.revision ?? 0);
    });
    const initialRevision = yield* current;
    if (!installed || (installed.generation ?? 0) !== generation)
        yield* tables.put(metadata, "head", {
            source,
            revision: initialRevision,
            ...(generation && { generation, journalFloor: initialRevision }),
            ...(capture && { capture: capture.id }),
            ...(watchOnly && { watchOnly: true }),
        });

    const dirty = Effect.fnUntraced(function* (after: number, head: number) {
        // Projection reconciliation may run in a write transaction. A native
        // log need not support decoding from inside its own writer.
        if (
            capture ||
            watchOnly ||
            after > head ||
            head - after > 256 ||
            after < ((yield* tables.get(metadata, "head"))?.journalFloor ?? 0)
        )
            return;
        const keys = new Map<string, Set<Key>>();
        const entries = yield* tables.query(journal, { where: gt(field("revision"), after) });
        if (entries.length !== head - after) return;
        for (const row of entries)
            for (const { objectType, key } of row.value.commit.changes) {
                let set = keys.get(objectType);
                if (!set) keys.set(objectType, (set = new Set()));
                set.add(key);
            }
        return keys;
    });

    const countFloor = (revision: number) =>
        Math.max(0, Number.isFinite(maxCommits) ? revision - maxCommits : 0);
    const append = Effect.fnUntraced(function* <E>(
        changes: ReadonlyMap<
            string,
            {
                readonly kind: "put" | "delete";
                readonly objectType: string;
                readonly key: Key;
                readonly value?: Record<string, unknown>;
            }
        >,
        get: (objectType: string, key: Key) => Effect.Effect<Record<string, unknown> | undefined, E>,
        operationId?: string
    ) {
        // Read final rows only for the built-in journal. Native readers decode
        // the WAL tuple. A failed read or tag aborts the enclosing transaction.
        const published: ObjectChange[] = capture
            ? []
            : yield* Effect.forEach(changes.values(), (change) =>
                  Effect.gen(function* () {
                      if (change.kind === "delete") return { ...change, kind: "delete" as const };
                      const value = change.value ?? (yield* get(change.objectType, change.key));
                      if (value === undefined)
                          return yield* fault(
                              "Internal",
                              "A written object is unavailable during publication."
                          );
                      return { ...change, kind: "put" as const, value };
                  })
              );
        const revision = yield* tables.allocateRevision(journal.name, initialRevision);
        if (!Number.isSafeInteger(revision))
            return yield* fault("Unavailable", "Backend journal revision exhausted.");
        const encodedCursor = cursor(revision);
        const committedAt = yield* Clock.currentTimeMillis;
        if (capture) {
            const head = yield* tables.get(metadata, "head");
            if (!head || head.capture !== capture.id || head.revision >= revision)
                return yield* fault("Internal", "Lost native capture binding.");
            yield* capture.tag({
                revision,
                previous: head.revision,
                committedAt,
                operationId,
                keys: Array.from(changes.values(), ({ objectType, kind, key }) => ({
                    objectType,
                    kind,
                    key,
                })),
            });
            yield* tables.put(metadata, "head", { ...head, revision });
            return encodedCursor;
        }
        const commit: BackendCommit = { cursor: encodedCursor, operationId, changes: published };
        if (!(yield* tables.insert(journal, revision, { revision, commit, committedAt })))
            return yield* fault("Internal", "Publication revision was already committed.");
        if (countFloor(revision) > 0) {
            const head = yield* tables.get(metadata, "head");
            const floor = Math.min(countFloor(revision), head?.retained?.after ?? Infinity);
            if (floor > 0) {
                const retired = yield* tables.query(journal, {
                    where: lte(field("revision"), floor),
                    orderBy: [{ field: field("revision") }],
                    limit: 100,
                });
                if (head && retired.length)
                    yield* tables.put(metadata, "head", {
                        ...head,
                        revision,
                        journalFloor: Math.max(head.journalFloor ?? 0, retired.at(-1)!.value.revision),
                    });
                for (const row of retired) yield* tables.delete(journal, row.key);
            }
        }
        return encodedCursor;
    });

    const readPage = Effect.fnUntraced(function* (
        after: number,
        head: number,
        limit: number,
        internal: boolean
    ) {
        const metadataHead = yield* tables.get(metadata, "head");
        const floor = Math.max(metadataHead?.journalFloor ?? 0, internal ? 0 : countFloor(head));
        if (after < floor || (internal && !capture && metadataHead?.retained?.after !== after))
            return yield* expired();
        if (after === head)
            return { entries: [] as { revision: number; commit: BackendCommit }[], hasMore: false };
        if (capture) {
            const page = yield* capture.read({ after, through: head, limit });
            if (!page || page.length === 0 || page.length > limit) return yield* expired();
            const now = yield* Clock.currentTimeMillis;
            const entries: { revision: number; commit: BackendCommit }[] = [];
            let position = after;
            for (const { revision, previous, committedAt, changes, operationId } of page) {
                if (
                    previous !== position ||
                    !Number.isSafeInteger(revision) ||
                    revision <= position ||
                    revision > head ||
                    !Number.isFinite(committedAt) ||
                    (!internal && maxAgeMs !== undefined && committedAt <= now - maxAgeMs)
                )
                    return yield* expired();
                entries.push({ revision, commit: { cursor: cursor(revision), changes, operationId } });
                position = revision;
            }
            return { entries, hasMore: position < head };
        }
        const rows = yield* tables.query(journal, {
            where: gt(field("revision"), after),
            orderBy: [{ field: field("revision") }],
            limit: limit + 1,
        });
        if (
            !rows.length ||
            (!internal &&
                maxAgeMs !== undefined &&
                rows[0]!.value.committedAt <= (yield* Clock.currentTimeMillis) - maxAgeMs)
        )
            return yield* expired();
        return { entries: rows.slice(0, limit).map((row) => row.value), hasMore: rows.length > limit };
    });
    const pull = Effect.fnUntraced(function* (request: {
        readonly cursor?: string;
        readonly limit?: number;
    }) {
        const head = yield* current;
        const after = yield* parseCursor(request.cursor, head);
        const limit = request.limit ?? 100;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
            return yield* fault("InvalidRequest", "Change page limit must be between 1 and 1000.");
        const { entries, hasMore } = yield* readPage(after, head, limit, false);
        return {
            commits: entries.map((row) => row.commit),
            cursor: cursor(entries.at(-1)?.revision ?? head),
            hasMore,
        };
    });

    const upgrade: UpgradeCapture = {
        id: JSON.stringify([source, generation, capture?.id]),
        current,
        // External log retention belongs to the adapter. A gap triggers a
        // fresh copy rather than silently skipping an unavailable segment.
        retain: capture
            ? undefined
            : Effect.fnUntraced(function* (operationId: string, after?: number) {
                  const head = yield* tables.get(metadata, "head", { forUpdate: true });
                  if (
                      !head ||
                      head.source !== source ||
                      (head.generation ?? 0) !== generation ||
                      (head.retained && head.retained.operationId !== operationId)
                  )
                      return yield* configurationError(
                          "module",
                          "Cannot retain another source's change log."
                      );
                  yield* tables.put(metadata, "head", {
                      ...head,
                      retained: after === undefined ? undefined : { operationId, after },
                  });
              }),
        read: ({ after, through, limit }) =>
            readPage(after, through, limit, true).pipe(
                Effect.map(({ entries }) =>
                    entries.map(({ revision, commit }) => ({ revision, changes: commit.changes }))
                ),
                Effect.catchTag("BackendError", (cause) =>
                    cause.kind === "HistoryExpired"
                        ? Effect.succeed(undefined)
                        : Effect.fail(configurationError("module", cause.message))
                )
            ),
    };

    const expiredEntries = (now: number, revision: number, retained?: Head["retained"]) => {
        const conditions = [lte(field("revision"), countFloor(revision))];
        if (maxAgeMs !== undefined && Number.isFinite(maxAgeMs))
            conditions.push(lte(field("committedAt"), now - maxAgeMs));
        return retained ? and(or(...conditions), lte(field("revision"), retained.after)) : or(...conditions);
    };
    const hasGarbage = Effect.fnUntraced(function* (now: number) {
        if (capture || watchOnly) return false;
        return (
            (yield* tables.query(journal, {
                where: expiredEntries(now, yield* current, (yield* tables.get(metadata, "head"))?.retained),
                limit: 1,
            })).length > 0
        );
    });
    const collect = Effect.fnUntraced(function* (now: number) {
        if (capture || watchOnly) return;
        const revision = yield* current;
        const head = yield* tables.get(metadata, "head");
        const expired = yield* tables.query(journal, {
            where: expiredEntries(now, revision, head?.retained),
            orderBy: [{ field: field("revision") }],
            limit: 100,
        });
        if (head && expired.length)
            yield* tables.put(metadata, "head", {
                ...head,
                revision,
                journalFloor: Math.max(head.journalFloor ?? 0, ...expired.map((row) => row.value.revision)),
            });
        for (const row of expired) yield* tables.delete(journal, row.key);
    });
    return { source, current, cursor, dirty, append, pull, upgrade, hasGarbage, collect };
});
