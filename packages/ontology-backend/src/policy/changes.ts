import { and, eq, evaluateQuery, field, inArray, lte } from "@party-stack/ontology-storage";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Schema, Stream } from "effect";
import { BackendError, classifyBackendFailure } from "../errors.js";
import { policyView } from "../policy.js";
import { grantImpact, grantKeyLimit } from "./planner.js";
import type { DeliveryPolicy } from "../delivery.js";
import type { ObjectChange, OntologyBackendService } from "../index.js";
import type { QueryReader } from "../query.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Key, OntologyStorageError } from "@party-stack/ontology-storage";
import type { TablesService, Transaction } from "@party-stack/ontology-storage/tables";

type Feed = NonNullable<OntologyBackendService["changes"]>;
// Witnesses only hold JSON scalars. Packing them once skips one tagged
// value tree per read, write and digest. Accept old arrays until expiry.
const Witness = Schema.Struct({
    objectType: Schema.String,
    key: Schema.Union([Schema.String, Schema.Finite]),
    hash: Schema.String,
});
type Witness = typeof Witness.Type;
const unpack = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Witness)));
const legacy = Schema.decodeUnknownSync(Schema.Array(Witness));
type Checkpoint = { identity: string; binding: string; revision: number; expiresAt: number };
const encoder = new TextEncoder();
const codec = Table.make<unknown>({ name: "projected-value" });
const changeError = (kind: BackendError["kind"], message: string) =>
    new BackendError({ operation: "changes", kind, message, retryable: false });
const expired = () => changeError("HistoryExpired", "Acquire a fresh authorized view.");
const identity = (type: string, key: Key) => JSON.stringify([type, key]);

/** A single PK-correlated grant can change for two reasons. Direct edits
 * come from the journal, including deleted or moved rows. A parent edit
 * affects its current children, whose foreign key may be private. Read
 * those from the same snapshot and always reapply the original policy. */
export const affected = Effect.fnUntraced(function* (
    reader: QueryReader,
    context: Record<string, unknown>,
    type: string,
    impact: ReturnType<typeof grantImpact>,
    dirty: Map<string, Set<Key>>,
    previous: number,
    maxRecords: number
) {
    if (!impact.perKey) return;
    const direct = dirty.get(type);
    if (!impact.types.some((name) => name !== type && dirty.has(name))) return direct && { keys: direct };
    const link = impact.via;
    if (!link) return;
    const parents = dirty.get(link.parent);
    if (!parents || parents.size > grantKeyLimit || (direct?.size ?? 0) > grantKeyLimit) return;
    // Avoid expanding a large private relation when the visible set is
    // small. One extra row tells us to abandon the probe and read it whole.
    const limit = Math.min(maxRecords, direct ? grantKeyLimit : Math.max(grantKeyLimit, previous));
    const candidates = yield* reader.loadSubset(type, {
        where: inArray(field(link.field), [...parents]),
        limit: limit + 1,
    });
    if (candidates.length > limit) return;
    const keys = new Set(direct);
    for (const row of candidates) keys.add(row.key);
    if (direct || !keys.size) return keys.size <= limit ? { keys } : undefined;

    // Only parents changed. This relation is complete for these keys and
    // each child witnesses exactly one parent. Reuse the input rows in
    // policy evaluation so a large transfer still takes two indexed reads.
    const restriction = inArray(field(link.primaryKey), [...parents]);
    const narrowed = yield* policyView(
        {
            ir: reader.ir,
            loadSubset(name, scan = {}, select, budget) {
                if (name === type)
                    return Effect.try({
                        try: () => evaluateQuery(candidates, scan),
                        catch: (cause) => classifyBackendFailure("changes", cause),
                    });
                if (name !== link.parent) return reader.loadSubset(name, scan, select, budget);
                return reader.loadSubset(
                    name,
                    { ...scan, where: scan.where ? and(scan.where, restriction) : restriction },
                    select,
                    budget
                );
            },
        },
        context
    );
    return { keys, rows: yield* narrowed.tx.loadSubset(type) };
});

/** The private journal identifies dirty inputs, never what to disclose.
 * A checkpoint contains only the keys and digests a reader has already
 * received. Even a retry after losing a response evaluates today's grants.
 * Keep the small header separate so an unchanged pull is a point read. */
export function projectionCheckpoints(options: {
    tables: TablesService;
    namespace: string;
    delivery?: DeliveryPolicy;
    current: Effect.Effect<number, OntologyStorageError>;
    dirty: (
        after: number,
        head: number
    ) => Effect.Effect<Map<string, Set<Key>> | undefined, OntologyStorageError>;
    wakes: NonNullable<Feed["watch"]>;
}) {
    const { tables, namespace } = options;
    const checkpoints = Table.make<Checkpoint>({ name: JSON.stringify(["backend", namespace, "views"]) });
    const manifests = Table.make<Witness[] | string>({
        name: JSON.stringify(["backend", namespace, "membership"]),
    });
    const {
        retentionMs = 60_000,
        maxRecords = 10_000,
        maxBytes = 16 * 1024 * 1024,
        maxSubscriptions = 32,
    } = options.delivery ?? {};
    const readManifest = Effect.fnUntraced(function* (
        tx: Transaction,
        cursor: string,
        checkpoint: Checkpoint
    ) {
        const stored = yield* tx.get(manifests, cursor);
        // A valid but incomplete list can silently miss a revocation. Never
        // advance a cursor whose membership does not match its header.
        if (
            stored === undefined ||
            digestBytesSync(encoder.encode(manifests.encode(stored))) !== checkpoint.identity
        )
            return yield* expired();
        return yield* Effect.try({
            try: () => (typeof stored === "string" ? unpack(stored) : legacy(stored)),
            catch: expired,
        });
    });
    const ensureIndexes = Effect.gen(function* () {
        yield* tables.ensureIndex(checkpoints, { name: "expiry", field: field("expiresAt") });
        yield* tables.ensureIndex(checkpoints, { name: "binding", field: field("binding") });
    });
    const remove = Effect.fnUntraced(function* (tx: Transaction, token: Key) {
        yield* tx.delete(checkpoints, token);
        yield* tx.delete(manifests, token);
    });
    const collectGarbage = tables
        .transaction((tx) =>
            Effect.gen(function* () {
                const rows = yield* tx.query(checkpoints, {
                    where: lte(field("expiresAt"), yield* Clock.currentTimeMillis),
                    limit: 8,
                });
                for (const row of rows) yield* remove(tx, row.key);
            })
        )
        .pipe(Effect.mapError((error) => classifyBackendFailure("changes", error)));

    function bind(
        binding: string,
        reader: QueryReader,
        visible: OntologyIR,
        context: Record<string, unknown>
    ): Feed {
        // Binding a route for an ordinary query should never compile a
        // whole-dataset projection. Most callers only select a few roots.
        const dependencies = new Map<string, ReturnType<typeof grantImpact>>();
        const resolve = (name: string) => {
            const plan = dependencies.get(name) ?? grantImpact(reader.ir, name);
            dependencies.set(name, plan);
            return plan;
        };
        const pull: Feed["pull"] = ({ cursor, limit = 100 }) =>
            tables
                .transaction((tx) =>
                    Effect.gen(function* () {
                        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
                            return yield* changeError(
                                "InvalidRequest",
                                "Page limit must be between 1 and 1000 commits."
                            );
                        if (
                            [retentionMs, maxBytes, maxRecords, maxSubscriptions].some(
                                (value) => !Number.isSafeInteger(value) || value < 1
                            )
                        )
                            return yield* changeError(
                                "InvalidConfiguration",
                                "Projection limits must be positive integers."
                            );
                        const now = yield* Clock.currentTimeMillis;
                        const old = cursor === undefined ? undefined : yield* tx.get(checkpoints, cursor);
                        if (cursor !== undefined && (!old || old.binding !== binding || old.expiresAt <= now))
                            return yield* expired();
                        const revision = yield* options.current;
                        const expiresAt = now + retentionMs;
                        if (old && cursor !== undefined && old.revision === revision) {
                            if (old.expiresAt - now <= retentionMs / 2)
                                yield* tx.put(checkpoints, cursor, { ...old, expiresAt });
                            return { cursor, commits: [], hasMore: false };
                        }
                        const prior = old && cursor !== undefined ? yield* readManifest(tx, cursor, old) : [];
                        const dirty = old ? yield* options.dirty(old.revision, revision) : undefined;
                        const view = yield* policyView(reader, context);
                        const membership = new Map<string, Witness>();
                        const previous = new Map<string, Set<Key>>();
                        for (const row of prior) {
                            membership.set(identity(row.objectType, row.key), row);
                            let keys = previous.get(row.objectType);
                            if (!keys) previous.set(row.objectType, (keys = new Set()));
                            keys.add(row.key);
                        }
                        const changes: ObjectChange[] = [];
                        let bytes = 0;
                        const overflow = () =>
                            changeError(
                                "RateLimited",
                                "Authorized view exceeds the feed budget. Subscribe to a narrower query."
                            );
                        for (const root of visible.objectTypes) {
                            const impact = dirty && resolve(root.name);
                            if (dirty && impact && !impact.types.some((type) => dirty.has(type))) continue;
                            const priorKeys = previous.get(root.name);
                            const delta =
                                dirty && impact
                                    ? yield* affected(
                                          reader,
                                          context,
                                          root.name,
                                          impact,
                                          dirty,
                                          priorKeys?.size ?? 0,
                                          maxRecords
                                      )
                                    : undefined;
                            const keys = delta?.keys;
                            if (keys?.size === 0) continue;
                            const missing = keys ? new Set(keys) : (priorKeys ?? new Set<Key>());
                            const rows =
                                delta?.rows ??
                                (yield* view.tx.loadSubset(
                                    root.name,
                                    keys ? { where: inArray(field(root.primaryKey), [...keys]) } : {}
                                ));
                            for (const { key, value } of rows) {
                                missing.delete(key);
                                const id = identity(root.name, key);
                                const encoded = encoder.encode(codec.encode(value));
                                const hash = digestBytesSync(encoded);
                                if (membership.get(id)?.hash === hash) continue;
                                membership.set(id, { objectType: root.name, key, hash });
                                changes.push({ kind: "put", objectType: root.name, key, value });
                                bytes += encoded.byteLength + encoder.encode(id).byteLength;
                                if (changes.length > maxRecords || bytes > maxBytes) return yield* overflow();
                            }
                            for (const key of missing) {
                                const id = identity(root.name, key);
                                if (!membership.delete(id)) continue;
                                changes.push({ kind: "delete", objectType: root.name, key });
                                bytes += encoder.encode(id).byteLength;
                                if (changes.length > maxRecords || bytes > maxBytes) return yield* overflow();
                            }
                        }
                        // Reuse only the most recent published view. If a reader
                        // observed B between two samples of A, the second A
                        // must still wake it even if private hints coalesced.
                        const [latest] = yield* tx.query(checkpoints, {
                            where: eq(field("binding"), binding),
                            orderBy: [{ field: field("revision"), direction: "desc" }],
                            limit: 1,
                        });
                        if (!changes.length && old && cursor !== undefined && latest?.key === cursor) {
                            yield* tx.put(checkpoints, cursor, { ...old, revision, expiresAt });
                            return { commits: [], cursor, hasMore: false };
                        }
                        if (membership.size > maxRecords) return yield* overflow();
                        const witnesses = [...membership.keys()].sort().map((id) => membership.get(id)!);
                        const packed = JSON.stringify(witnesses);
                        const encoded = encoder.encode(manifests.encode(packed));
                        if (encoded.byteLength > maxBytes) return yield* overflow();
                        const signature = digestBytesSync(encoded);
                        const token =
                            latest && latest.value.expiresAt > now && latest.value.identity === signature
                                ? String(latest.key)
                                : crypto.randomUUID();
                        if (token !== latest?.key) {
                            // Bound retained cursors even when an idle host never runs maintenance.
                            const oldest = yield* tx.query(checkpoints, {
                                orderBy: [{ field: field("expiresAt") }],
                                limit: maxSubscriptions,
                            });
                            if (oldest.length === maxSubscriptions) yield* remove(tx, oldest[0]!.key);
                            yield* tx.put(manifests, token, packed);
                        }
                        yield* tx.put(checkpoints, token, {
                            identity: signature,
                            binding,
                            revision,
                            expiresAt,
                        });
                        return {
                            commits: changes.length ? [{ cursor: token, changes }] : [],
                            cursor: token,
                            hasMore: false,
                        };
                    })
                )
                .pipe(Effect.mapError((error) => classifyBackendFailure("changes", error)));
        return {
            mode: "projection",
            pull,
            // Register first. Never forward even the count of private commits.
            watch: Effect.gen(function* () {
                const hints = yield* options.wakes;
                let { cursor } = yield* pull({});
                return hints.pipe(
                    Stream.mapEffect(() =>
                        pull({ cursor }).pipe(
                            Effect.map((page) => {
                                const changed = page.cursor !== cursor;
                                cursor = page.cursor;
                                return changed;
                            })
                        )
                    ),
                    Stream.filter((changed) => changed),
                    Stream.as(undefined)
                );
            }),
        };
    }
    return { bind, ensureIndexes, collectGarbage };
}
