import { Effect } from "effect";
import { configurationError } from "../errors.js";
import { Table, field } from "../model.js";
import { compiledModel } from "../ontology/model.js";
import { CurrentTransactions, TransactionIdentity } from "../transactionContext.js";
import { prepareColumns } from "./columns.js";
import { copyPage, copyTargets, installIndexes, publish, store, writeRows } from "./install.js";
import {
    catalog,
    checked,
    fence,
    fingerprint,
    moduleIdentity,
    pendingUpgrade,
    prepareInstallation,
    reserveHistory,
} from "./layout.js";
import type { OntologyStorageError } from "../errors.js";
import type { Key } from "../model.js";
import type { StorageModel } from "../ontology/model.js";
import type { TablesService, Transaction } from "../tables.js";
import type { ModuleInstallationOptions } from "./install.js";
import type { ModuleState, Prepared, RevisionGuard } from "./layout.js";

/** Trusted change capture for the entire source, before any per-caller
 * projection. Read in the caller's Tables snapshot. Return undefined only for
 * lost history. A transient outage should fail the step and preserve progress. */
export interface UpgradeCapture {
    readonly id: string;
    readonly current: Effect.Effect<number, OntologyStorageError>;
    /** Atomically retain history after this point, or release the reservation
     * when the cursor is omitted. External logs can expire and force a restart. */
    readonly retain?: (operationId: string, after?: number) => Effect.Effect<void, OntologyStorageError>;
    readonly read: (page: {
        after: number;
        through: number;
        limit: number;
    }) => Effect.Effect<readonly UpgradeCommit[] | undefined, OntologyStorageError>;
}
export interface UpgradeCommit {
    readonly revision: number;
    readonly changes: readonly { readonly objectType: string; readonly key: Key }[];
}
export interface UpgradeProgress {
    readonly operationId: string;
    readonly from: RevisionGuard;
    readonly to: RevisionGuard;
    /** Ready is advisory until the activation transaction fences writers and
     * verifies the cursor. Later writes can move a ready copy back to catch-up. */
    readonly phase: "copying" | "catchingUp" | "ready" | "resetting" | "cancelling" | "active" | "cancelled";
    readonly copiedRows: number;
    readonly replayedCommits: number;
    readonly restarts: number;
}
export interface UpgradeRequest {
    /** The default stops at ready. Activation and cancellation are explicit. */
    readonly desired?: "prepared" | "active" | "cancelled";
    /** Maximum rows to copy or erase, or whole source commits to replay, per call. */
    readonly limit?: number;
}
export interface OnlineUpgrade {
    readonly status: Effect.Effect<UpgradeProgress, OntologyStorageError>;
    readonly advance: (request?: UpgradeRequest) => Effect.Effect<UpgradeProgress, OntologyStorageError>;
}
export interface OnlineUpgradeOptions extends Omit<ModuleInstallationOptions, "adopt" | "expected"> {
    readonly expected: RevisionGuard;
    /** Stable across retries, including an unobserved activation commit. */
    readonly operationId: string;
    readonly capture?: (binding: {
        model: StorageModel;
        state: ModuleState;
    }) => Effect.Effect<UpgradeCapture, OntologyStorageError>;
}

interface Checkpoint extends UpgradeProgress {
    readonly intent: string;
    readonly sequence: number;
    readonly source?: string;
    readonly position?: number;
    readonly object: number;
    readonly through?: Readonly<Record<string, Key | null>>;
    readonly after?: Key;
}
const operations = (namespace: string) =>
    Table.make<Checkpoint>({ name: JSON.stringify(["ontology", namespace, "upgrades"]) });
const progress = ({
    operationId,
    from,
    to,
    phase,
    copiedRows,
    replayedCommits,
    restarts,
}: Checkpoint): UpgradeProgress => ({
    operationId,
    from,
    to,
    phase,
    copiedRows,
    replayedCommits,
    restarts,
});
const terminal = (row: Checkpoint) => row.phase === "active" || row.phase === "cancelled";
const invalid = (message: string) => configurationError("module.upgrade", message);
const outermost = (tables: TablesService) =>
    Effect.gen(function* () {
        if ((yield* CurrentTransactions).has(tables[TransactionIdentity] ?? tables))
            return yield* invalid("Online upgrades require independent transaction boundaries.");
    });

export const readUpgradeProgress = (tables: TablesService, namespace: string, operationId: string) =>
    tables.get(operations(namespace), operationId).pipe(Effect.map((value) => value && progress(value)));

function alreadyFinished(row: Checkpoint, desired?: UpgradeRequest["desired"]) {
    if (terminal(row) && desired && desired !== "prepared" && row.phase !== desired)
        return Effect.fail(invalid(`Cannot change an already ${row.phase} operation.`));
    return Effect.succeed(progress(row));
}

/** Re-read each affected key from one authoritative snapshot. Replaying the old
 * value would resurrect a delete, or retain bytes that no longer exist. Any
 * further change to a key appears again after this page's cursor. */
const replay = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    options: OnlineUpgradeOptions,
    targets: ReadonlyMap<string, string>,
    commits: readonly UpgradeCommit[]
) {
    const changed = new Map<string, Set<Key>>();
    for (const { changes } of commits)
        for (const { objectType, key } of changes) {
            if (!targets.has(objectType)) continue;
            let entries = changed.get(objectType);
            if (!entries) changed.set(objectType, (entries = new Set()));
            entries.add(key);
        }
    for (const [from, keys] of changed) {
        const source = store(prepared.source!, from);
        const rows = yield* tx.getMany(source.table, [...keys]);
        const converted = yield* checked(() =>
            rows.map(({ key, value }) => ({
                key,
                value: prepared.plan.row(from, value)!.value,
            }))
        );
        for (const row of rows) keys.delete(row.key);
        yield* writeRows(tx, prepared, options.blobs, targets.get(from)!, converted, [...keys]);
    }
});

// A copy must terminate even if an append-only workload creates more rows
// than one page per commit. Capture each tail under the same fence as the log
// position. The log will account for new rows on either side of this boundary.
const snapshot = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    capture: UpgradeCapture,
    operationId: string
) {
    const current = yield* capture.current;
    if (!Number.isSafeInteger(current) || current < 0) return yield* invalid("Invalid source position.");
    if (capture.retain) yield* capture.retain(operationId, current);
    const entries = yield* Effect.forEach(copyTargets(prepared).keys(), (name) =>
        Effect.gen(function* () {
            const { table } = store(prepared.source!, name);
            const page = yield* tx.query(table, {
                orderBy: [{ field: field(table.keyField!), direction: "desc" }],
                limit: 1,
            });
            return [name, page[0]?.key ?? null] as const;
        })
    );
    return { position: current, through: Object.fromEntries(entries) };
});

/** An activation cannot rely on writers having read the stamp row. A hot
 * storage binding may only have read the stamp's change token. A predicate
 * read on the one-row stamp table also fences those readers for the rest of
 * this write transaction, without issuing a write before a native log read. */
const fenceWriters = (tx: Transaction, prepared: Prepared) =>
    Effect.asVoid(tx.query(compiledModel(prepared.source!).stamp, { limit: 1 }));

const freshTypes = (prepared: Prepared) => {
    const active = new Set(Object.values(prepared.previous!.layout.objects).map((item) => item.table));
    return Object.keys(prepared.model.objects)
        .sort()
        .filter((name) => !active.has(store(prepared.model, name).table.name));
};

const cleanup = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    options: OnlineUpgradeOptions,
    checkpoint: Checkpoint,
    capture: UpgradeCapture | undefined,
    limit: number
): Effect.fn.Return<Checkpoint, OntologyStorageError> {
    const cancel = checkpoint.phase === "cancelling";
    const fresh = freshTypes(prepared);
    let object = checkpoint.object;
    while (object < fresh.length) {
        const name = fresh[object]!;
        const { table } = store(prepared.model, name);
        const keys = yield* tx.keys(table, { limit });
        if (keys.length) {
            yield* writeRows(tx, prepared, options.blobs, name, [], keys);
            return { ...checkpoint, object };
        }
        if (cancel) {
            for (const index of yield* tx.indexes(table)) yield* tx.dropIndex(table, index.name);
            if (tx.dropColumns) yield* tx.dropColumns(table.name);
        }
        object++;
    }
    if (cancel) return { ...checkpoint, phase: "cancelled" };
    yield* fenceWriters(tx, prepared);
    const start = yield* snapshot(tx, prepared, capture!, options.operationId);
    return {
        ...checkpoint,
        phase: "copying",
        ...start,
        object: 0,
        after: undefined,
        copiedRows: 0,
        replayedCommits: 0,
    };
});

interface Tail {
    readonly through: number;
    readonly commits: readonly UpgradeCommit[] | undefined;
}
const tail = Effect.fnUntraced(function* (capture: UpgradeCapture, after: number, limit: number) {
    const through = yield* capture.current;
    if (!Number.isSafeInteger(through) || through < after)
        return yield* invalid("The source position regressed.");
    if (through === after) return { through, commits: [] };
    const commits = yield* capture.read({ after, through, limit });
    if (commits) {
        if (!commits.length || commits.length > limit)
            return yield* invalid("Invalid migration change page.");
        let cursor = after;
        for (const { revision } of commits) {
            if (!Number.isSafeInteger(revision) || revision <= cursor || revision > through)
                return yield* invalid("Unordered migration change page.");
            cursor = revision;
        }
    }
    return { through, commits };
});

const portableStep = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    options: OnlineUpgradeOptions,
    checkpoint: Checkpoint,
    capture: UpgradeCapture | undefined,
    targets: ReadonlyMap<string, string>,
    page: Tail | undefined,
    { desired, limit }: Required<UpgradeRequest>
): Effect.fn.Return<Checkpoint, OntologyStorageError> {
    const { operationId } = options;
    if (desired === "cancelled" && checkpoint.phase !== "cancelling") {
        if (capture?.retain) yield* capture.retain(operationId);
        return yield* cleanup(
            tx,
            prepared,
            options,
            { ...checkpoint, phase: "cancelling", object: 0 },
            capture,
            limit
        );
    }
    if (checkpoint.phase === "resetting" || checkpoint.phase === "cancelling")
        return yield* cleanup(tx, prepared, options, checkpoint, capture, limit);
    if (checkpoint.phase === "copying") {
        const [from, to] = [...targets][checkpoint.object]!;
        if (!checkpoint.through || !Object.hasOwn(checkpoint.through, from))
            return yield* invalid("Missing source key boundary.");
        const copied = yield* copyPage(
            tx,
            prepared,
            options.blobs,
            from,
            to,
            limit,
            checkpoint.after,
            checkpoint.through[from]
        );
        const object = checkpoint.object + (copied.after === undefined ? 1 : 0);
        return {
            ...checkpoint,
            phase: object === targets.size ? "catchingUp" : "copying",
            copiedRows: checkpoint.copiedRows + copied.count,
            object,
            after: copied.after,
        };
    }
    let next = checkpoint;
    if (capture) {
        if (!page) return yield* invalid("Missing migration change page.");
        if (!page.commits) {
            if (capture.retain) yield* capture.retain(operationId);
            return {
                ...checkpoint,
                phase: "resetting",
                restarts: checkpoint.restarts + 1,
                object: 0,
                after: undefined,
            };
        }
        if (page.commits.length) {
            yield* replay(tx, prepared, options, targets, page.commits);
            const position = page.commits.at(-1)!.revision;
            if (capture.retain) yield* capture.retain(operationId, position);
            next = {
                ...checkpoint,
                position,
                replayedCommits: checkpoint.replayedCommits + page.commits.length,
            };
        }
        if (next.position !== page.through) return { ...next, phase: "catchingUp" };
    }
    if (desired !== "active") return { ...next, phase: "ready" };
    if (capture && next.position !== (yield* capture.current)) return { ...next, phase: "catchingUp" };
    if (capture?.retain) yield* capture.retain(operationId);
    yield* reserveHistory(tx, prepared);
    yield* publish(tx, prepared, options);
    return { ...next, phase: "active" };
});

/** Pin source history and open (or resume) a deployment. Every advance owns
 * its transaction boundary. A lease lives in durable state, independent of the
 * process doing the work. Multiple workers can race the same operation, but
 * only one can advance a particular checkpoint. */
export const prepareOnlineUpgrade = Effect.fn("Module.prepareOnlineUpgrade")(function* (
    options: OnlineUpgradeOptions
): Effect.fn.Return<OnlineUpgrade, OntologyStorageError> {
    const { tables, namespace, expected, operationId } = options;
    yield* outermost(tables);
    if (!operationId || !expected || !Number.isSafeInteger(expected.generation) || expected.generation < 1)
        return yield* invalid("Specify an operation ID and a guarded installed revision.");
    const ledger = operations(namespace);
    const owner = pendingUpgrade(namespace);
    const intent = yield* checked(() =>
        fingerprint([expected.revision, expected.generation, moduleIdentity(options.module).release])
    );
    const prior = yield* tables.get(ledger, operationId);
    if (prior && prior.intent !== intent)
        return yield* invalid("Operation ID already names a different upgrade.");
    if (prior && terminal(prior))
        return {
            status: Effect.succeed(progress(prior)),
            advance: (request) => alreadyFinished(prior, request?.desired),
        };
    const prepared = yield* tables.read((tx) => prepareInstallation(tx, options));
    if (!prepared.previous || !prepared.source || !prepared.changed)
        return yield* invalid("Online upgrades require an installed source and a new release.");
    const source = { model: prepared.source, state: prepared.previous };
    const targets = copyTargets(prepared);
    const capture = yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            yield* fence(tx, prepared, operationId);
            const existing = yield* tx.get(ledger, operationId, { forUpdate: true });
            if (existing && (terminal(existing) || existing.intent !== intent))
                return yield* invalid("The upgrade changed while opening. Reopen with its original request.");
            if (targets.size && !options.capture)
                return yield* invalid("A row copy requires coordinated capture on the source.");
            const log = targets.size ? yield* options.capture!(source) : undefined;
            if (log && !log.id) return yield* invalid("The capture service needs a stable identity.");
            if (existing) {
                if (existing.source !== log?.id || (yield* tx.get(owner, "active")) !== operationId)
                    return yield* invalid("The upgrade lost its source or layout reservation.");
                return log;
            }
            yield* reserveHistory(tx, prepared, true);
            yield* prepareColumns(tx, prepared, true);
            yield* installIndexes(tx, prepared, true);
            if (log) yield* fenceWriters(tx, prepared);
            const start = log && (yield* snapshot(tx, prepared, log, operationId));
            yield* tx.put(owner, "active", operationId);
            yield* tx.put(ledger, operationId, {
                intent,
                sequence: 0,
                source: log?.id,
                ...start,
                operationId,
                from: expected,
                to: { revision: prepared.state.revision, generation: prepared.state.layout.generation },
                phase: targets.size ? "copying" : "ready",
                object: 0,
                copiedRows: 0,
                replayedCommits: 0,
                restarts: 0,
            });
            return log;
        })
    );
    const checkpoint = Effect.gen(function* () {
        const value = yield* tables.get(ledger, operationId);
        if (!value || value.intent !== intent) return yield* invalid("Missing upgrade checkpoint.");
        return value;
    });
    const advance: OnlineUpgrade["advance"] = Effect.fn("Module.advance")(function* ({
        desired = "prepared",
        limit = 256,
    }: UpgradeRequest = {}) {
        yield* outermost(tables);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
            return yield* invalid("Upgrade batch size must be between 1 and 1000.");
        // Read the log without holding a writer fence or performing any writes.
        // Some native logs prohibit decoding from a transaction with writes.
        const { observed, page } = yield* tables.read(() =>
            Effect.gen(function* () {
                const observed = yield* checkpoint;
                const read =
                    desired !== "cancelled" &&
                    (observed.phase === "catchingUp" || observed.phase === "ready");
                const page = read && capture ? yield* tail(capture, observed.position!, limit) : undefined;
                return { observed, page };
            })
        );
        if (terminal(observed)) return yield* alreadyFinished(observed, desired);
        return yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                // Same lock order as an ordinary install. Only activation needs a
                // write fence on the model stamp. Source edits continue during copy.
                yield* tx.get(catalog(namespace), "active", { forUpdate: true });
                const active = yield* tx.get(owner, "active", { forUpdate: true });
                const latest = yield* tx.get(ledger, operationId, { forUpdate: true });
                if (!latest || latest.intent !== intent) return yield* invalid("Missing upgrade checkpoint.");
                if (terminal(latest) || latest.sequence !== observed.sequence)
                    return yield* alreadyFinished(latest, desired);
                if (active !== operationId) return yield* invalid("A competing upgrade owns the layout.");
                let finalPage = page;
                const canFinish =
                    !page ||
                    (page.commits && (page.commits.at(-1)?.revision ?? latest.position) === page.through);
                if (
                    desired === "active" &&
                    canFinish &&
                    (latest.phase === "ready" || latest.phase === "catchingUp")
                ) {
                    yield* fence(tx, prepared, operationId);
                    yield* fenceWriters(tx, prepared);
                    // An edit between the snapshot and fence is common on a
                    // busy source. Drain the final bounded page under the fence
                    // instead of waiting for a naturally quiet interval.
                    if (capture && page && page.through !== (yield* capture.current))
                        finalPage = yield* tail(capture, latest.position!, limit);
                }
                const next = yield* portableStep(tx, prepared, options, latest, capture, targets, finalPage, {
                    desired,
                    limit,
                });
                if (terminal(next)) yield* tx.delete(owner, "active");
                yield* tx.put(ledger, operationId, { ...next, sequence: latest.sequence + 1 });
                return progress(next);
            })
        );
    });
    return { status: Effect.map(checkpoint, progress), advance };
});
