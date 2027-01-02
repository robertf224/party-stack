import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { withoutDefaultIds } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionSignature } from "@party-stack/ontology-storage";
import { compileUpgradePlan, supportedRevision } from "@party-stack/ontology-storage/module";
import { overlay } from "@party-stack/ontology-storage/overlay";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Schema } from "effect";
import { cachedCopy, withCachedCopy, encryptedCacheCodec } from "./encryptedCache.js";
import { resetReplicaHead } from "./reset.js";
import { planRewrite, type RowReader, type RowRewrite } from "./rowRewrite.js";
import type { PinState } from "./pins.js";
import type { ActionRequest, OntologyBackendService, ActionReceipt } from "@party-stack/ontology-backend";
import type { PendingAction } from "@party-stack/ontology-backend/protocol";
import type { OntologyIR, ReleaseManifest } from "@party-stack/ontology-spec";
import type { Encrypted } from "@party-stack/ontology-spec/values";
import type { OntologyStorageError } from "@party-stack/ontology-storage";
import type { BlobStorageService, BlobStorageError } from "@party-stack/ontology-storage/blobs";
import type { UpgradePlan } from "@party-stack/ontology-storage/module";
import type { Overlay, Override } from "@party-stack/ontology-storage/overlay";
import type { Key, Row, Transaction } from "@party-stack/ontology-storage/tables";

export type DefinitionChange = "error" | "reset" | { readonly migrate: ReleaseManifest };
export interface LocalAction extends PendingAction {
    readonly includedInBase?: true;
    /** A migration could not safely translate this input. Only explicit editing
     * or removal can release the queue. Never retry it under a reused name. */
    readonly incompatibleRevision?: string;
}
/** The first request and its resolved inputs remain private to this replica
 * until the edit is settled, explicitly replaced or removed. A custom handler
 * has no declarative write set to compare with the next revision. */
export interface SavedSubmission {
    readonly revision?: string;
    readonly invocation: ActionRequest;
    readonly requestIdentity: string;
    readonly custom: boolean;
}
type Value = Record<string, unknown>;
const invalid = (message: string) =>
    new BackendError({ operation: "replica.upgrade", kind: "SchemaMismatch", retryable: false, message });
const checked = <A>(message: string, run: () => A) => Effect.try({ try: run, catch: () => invalid(message) });
const equal = (a: OntologyIR, b: OntologyIR) =>
    ontologyDefinitionSignature(withoutDefaultIds(a)) === ontologyDefinitionSignature(withoutDefaultIds(b));

export function resolveUpgrade(
    module: ReleaseManifest,
    ir: OntologyIR,
    stored?: { signature: string; revision?: string }
) {
    if (!equal(module.ontology, ir)) throw new Error("The module must target the active definition.");
    const previous = stored && Table.make<OntologyIR>({ name: "previous" }).decode(stored.signature);
    if (!previous || (!stored?.revision && equal(previous, ir))) return compileUpgradePlan(module, module);
    if (stored?.revision) {
        const candidate = supportedRevision(module, stored.revision);
        if (!candidate || !equal(candidate.ontology, previous))
            throw new Error("The installed definition does not identify one supported revision.");
        return compileUpgradePlan(module, candidate);
    }
    const candidates = [...(module.migrations?.map((t) => t.from) ?? []), module].filter((revision) =>
        equal(revision.ontology, previous)
    );
    if (candidates.length !== 1)
        throw new Error("The installed definition does not identify one supported revision.");
    return compileUpgradePlan(module, candidates[0]!);
}

/** The same codecs back the live engine and a prior revision during startup.
 * In particular, encrypted cache copies live outside the portable row schema. */
export function cacheView(
    ir: OntologyIR,
    type: OntologyIR["objectTypes"][number],
    schemas: ReturnType<typeof compileEffectSchemas>,
    name: (part: string) => string,
    parent: boolean
) {
    const encrypted = type.properties
        .filter((property) => {
            let resolved = resolveType(ir, property.type);
            while (resolved.kind === "optional") resolved = resolveType(ir, resolved.value.type);
            return resolved.kind === "encrypted";
        })
        .map((p) => p.name);
    const schema = Schema.toEncoded(schemas.objectSchemas[type.name]!);
    const reader: RowReader = {};
    const codec = encryptedCacheCodec(
        { encode: Schema.encodeSync(schema), decode: Schema.decodeUnknownSync(schema) },
        encrypted
    );
    const base = Table.make<Value>({
        name: name(`${parent ? "parent-base" : "base"}:${type.name}`),
        keyField: type.primaryKey,
        codec: {
            encode: codec.encode,
            decode: (row) => codec.decode(reader.adapt ? reader.adapt(row) : row),
        },
    });
    const inherited = parent
        ? overlay(base, { name: name(`parent-overlay:${type.name}`) }).overrides
        : undefined;
    return { reader, encrypted, view: overlay(base, { name: name(`overlay:${type.name}`), inherited }) };
}

const pageSize = 256;
const pages = Effect.fnUntraced(function* <A, E>(
    tx: Transaction,
    table: Table<A>,
    accept: (rows: readonly Row<A>[]) => Effect.Effect<void, E>
) {
    let after: Key | undefined;
    for (;;) {
        const keys = yield* tx.keys(table, { limit: pageSize, after });
        if (!keys.length) return;
        const rows = yield* tx.getMany(table, keys);
        yield* accept(rows);
        if (keys.length < pageSize) return;
        after = keys[keys.length - 1];
    }
});

const requestCodec = Table.make<ActionRequest>({ name: "identity" });
const receiptFor = (plan: UpgradePlan, receipt: ActionReceipt) => {
    const { cursor: _cursor, affected, ...evidence } = receipt;
    if (!affected) return evidence;
    return {
        ...evidence,
        affected: affected.flatMap((target) => {
            const next = plan.translateObjectType(target.objectType);
            return next ? [{ ...target, objectType: next }] : [];
        }),
    };
};

function migrateAction(
    plan: UpgradePlan,
    entry: LocalAction,
    backend: OntologyBackendService,
    custom: ReadonlySet<string>,
    owned: boolean,
    priorCustom: boolean
): LocalAction {
    if (entry.incompatibleRevision) return entry;
    const active =
        owned &&
        !entry.includedInBase &&
        !entry.receipt &&
        entry.state !== "acknowledged" &&
        entry.completedAt === undefined;
    const ambiguous = entry.state === "sending" || entry.failureOutcome === "unknown";
    const receipt = entry.receipt && receiptFor(plan, entry.receipt);
    const translate = (request: ActionRequest) => {
        const translated = plan.migrateAction(request.name, request.parameters);
        if (!translated.explicit && (priorCustom || custom.has(translated.actionType)))
            throw new Error("A custom action needs explicit compatibility.");
        if (active && ambiguous) {
            // A retry can compare an old request with the new payload only if
            // the translation preserved every input, including omitted inputs.
            let name = request.name;
            for (const step of plan.steps) {
                const action = step.actions.get(name);
                if (!action || action.kind === "blocked" || !action.parameters.backward)
                    throw new Error("Ambiguous old request.");
                name = action.target;
            }
        }
        return { ...request, name: translated.actionType, parameters: translated.parameters };
    };
    try {
        // The original request may have omitted replay defaults that the
        // execution copy has already resolved. Migrate them independently.
        const invocation = translate(entry.invocation);
        const requestIdentity = requestCodec.encode(translate(requestCodec.decode(entry.requestIdentity)));
        const converted = { ...entry, invocation, requestIdentity, ...(receipt && { receipt }) };
        if (!active || !ambiguous || entry.state === "blocked") return converted;
        const safe =
            !entry.retryRequiresAcknowledgement &&
            (backend.speculative || supportsActionRetry(backend, invocation.name));
        return {
            ...converted,
            state: safe ? "queued" : "blocked",
            failureOutcome: "unknown",
            retryRequiresAcknowledgement: !safe,
            failure: "Unavailable",
            failureMessage: "The previous submission may already have committed.",
        };
    } catch {
        // Pending actions that were accepted by the parent are neither restaged
        // nor resent. Their stable IDs remain selected until settlement.
        if (!active)
            return {
                ...entry,
                ...(receipt && { receipt }),
                prediction: "dropped",
                predictionFailure: "SchemaMismatch",
                predictionMessage: "The accepted request belongs to a retired revision.",
            };
        return {
            ...entry,
            state: "blocked",
            incompatibleRevision: plan.from.revision,
            failure: "SchemaMismatch",
            failureMessage:
                "This action needs review under the new definition. Edit or remove the original request.",
            failureOutcome: ambiguous ? "unknown" : "not-committed",
            retryRequiresAcknowledgement: ambiguous,
            failureRetryable: false,
            failureIssues: undefined,
            nextAttemptAt: undefined,
            prediction: "dropped",
        };
    }
}

const migrateActions = Effect.fnUntraced(function* (
    tx: Transaction,
    name: (part: string) => string,
    plan: UpgradePlan,
    backend: OntologyBackendService,
    custom: ReadonlySet<string>
) {
    const submissions = Table.make<SavedSubmission>({ name: name("outbox-submission") });
    for (const part of ["outbox", "completed", "parent-pending", "parent-completed"]) {
        const table = Table.make<LocalAction>({ name: name(part) });
        yield* pages(tx, table, (rows) =>
            Effect.gen(function* () {
                const owned = part === "outbox";
                const previous = new Map(
                    owned
                        ? (yield* tx.getMany(
                              submissions,
                              rows.map((r) => r.key)
                          )).map((r) => [r.key, r.value])
                        : []
                );
                const converted = yield* checked("Invalid saved action evidence.", () =>
                    rows.map(({ key, value }) => ({
                        key,
                        value: migrateAction(
                            plan,
                            value,
                            backend,
                            custom,
                            owned,
                            previous.get(key)?.custom ?? false
                        ),
                    }))
                );
                if (owned)
                    yield* tx.putMany(
                        submissions,
                        rows.map(({ key, value }, index) => {
                            const original = previous.get(key);
                            return {
                                key,
                                value: {
                                    revision: original?.revision ?? plan.from.revision,
                                    invocation: original?.invocation ?? value.invocation,
                                    requestIdentity: original?.requestIdentity ?? value.requestIdentity,
                                    custom: custom.has(converted[index]!.value.invocation.name),
                                },
                            };
                        })
                    );
                yield* tx.putMany(table, converted);
            })
        );
    }
    yield* tx.clear(Table.make({ name: name("journal-receipts") }));
});

type Member = { objectType: string; key: Key };
const migratePins = Effect.fnUntraced(function* (tx: Transaction, options: UpgradeOptions, keep: boolean) {
    const { name, plan, namespace, blobs, context } = options;
    const state = Table.make<PinState>({ name: name("query-pin") });
    const union = Table.make<Member & { owners: string[] }>({ name: name("pins") });
    // A prior generation can protect offline members until the new demand
    // installs. Membership never asserts that the new query is complete.
    const direct = Table.make<Member>({ name: name("upgrade:direct-pins") });
    if (keep)
        yield* pages(tx, union, (rows) =>
            Effect.gen(function* () {
                const mapped = yield* checked("Invalid offline pin.", () =>
                    rows.flatMap(({ value }) => {
                        if (value.owners) return [];
                        const next = plan.translateObjectType(value.objectType);
                        return next
                            ? [
                                  {
                                      key: JSON.stringify([next, value.key]),
                                      value: { objectType: next, key: value.key },
                                  },
                              ]
                            : [];
                    })
                );
                if (mapped.length) yield* tx.putMany(direct, mapped);
            })
        );
    yield* tx.clear(union);
    if (keep) {
        const singles = Table.make<Member>({ name: union.name });
        yield* pages(tx, direct, (rows) => tx.putMany(singles, rows));
        yield* tx.clear(direct);
    }
    for (const { key, value } of yield* tx.query(state)) {
        const id = String(key);
        const memberTable = Table.make<Member>({
            name: JSON.stringify(["replica", namespace, "pin-members", id]),
        });
        const translate = Effect.fnUntraced(function* (query: PinState["desired"]) {
            const document = yield* checked("The saved query cannot be translated.", () =>
                plan.translateQuery(query.query, "pin")
            );
            yield* executeQuery(document, {
                reader: { ir: plan.module.ontology, loadSubset: () => Effect.succeed([]) },
                context,
                inputs: query.inputs,
                mode: "pin",
            });
            return { ...query, query: document };
        });
        const desired =
            !value.removed && !value.incompatibleRevision
                ? yield* Effect.option(translate(value.desired))
                : undefined;
        const installed =
            keep && value.installed && desired?._tag === "Some"
                ? yield* Effect.option(translate(value.installed))
                : undefined;
        if (value.removed) yield* tx.delete(state, id);
        else if (desired?._tag === "Some") {
            yield* tx.put(state, id, {
                recordId: value.recordId,
                publishMigration: true,
                desired: desired.value,
                ...(installed?._tag === "Some" && {
                    installed: { ...installed.value, generation: crypto.randomUUID() },
                }),
            });
        } else {
            yield* tx.put(state, id, {
                recordId: value.recordId,
                publishMigration: true,
                desired: value.desired,
                incompatibleRevision: value.incompatibleRevision ?? plan.from.revision,
                error: {
                    kind: "SchemaMismatch",
                    message: "Replace this saved query to download it under the new definition.",
                },
            });
        }
        if (blobs) {
            if (installed?._tag !== "Some")
                yield* blobs
                    .in(tx)
                    .release(name(id === "head" ? "query-pin-bytes" : `query-pin-bytes:${id}`));
            yield* blobs
                .in(tx)
                .release(name(id === "head" ? "query-pin-pending-bytes" : `query-pin-pending-bytes:${id}`));
        }
        if (installed?._tag !== "Some") {
            yield* tx.clear(memberTable);
            continue;
        }
        // Stage renamed keys before replacing the table, including swaps.
        const staged = Table.make<Member>({ name: name("upgrade:pin-members") });
        yield* pages(tx, memberTable, (rows) =>
            Effect.gen(function* () {
                const members = yield* checked("Invalid stored pin members.", () =>
                    rows.flatMap(({ value }) => {
                        const next = plan.translateObjectType(value.objectType);
                        if (!next) return [];
                        return [
                            {
                                key: JSON.stringify([next, value.key]),
                                value: { objectType: next, key: value.key },
                            },
                        ];
                    })
                );
                if (!members.length) return;
                const existing = new Map(
                    (yield* tx.getMany(
                        union,
                        members.map((m) => m.key)
                    )).map((r) => [r.key, r.value.owners])
                );
                yield* tx.putMany(
                    union,
                    members.map((m) => ({
                        key: m.key,
                        value: { ...m.value, owners: [...(existing.get(m.key) ?? []), id] },
                    }))
                );
                yield* tx.putMany(staged, members);
            })
        );
        yield* tx.clear(memberTable);
        yield* pages(tx, staged, (rows) => tx.putMany(memberTable, rows));
        yield* tx.clear(staged);
    }
});

interface UpgradeOptions {
    readonly namespace: string;
    readonly name: (part: string) => string;
    readonly parent: boolean;
    readonly backend: OntologyBackendService;
    readonly custom: ReadonlySet<string>;
    readonly plan: UpgradePlan;
    readonly views: ReadonlyMap<string, Overlay<Value>>;
    readonly blobs?: BlobStorageService;
    readonly context?: Record<string, unknown>;
    readonly retain: (
        tx: Transaction,
        type: string,
        rows: readonly { key: Key; value?: Value; additional?: Value }[]
    ) => Effect.Effect<void, OntologyStorageError | BlobStorageError | BackendError>;
}

/** Rewrite cached rows under the startup write transaction. Copy only changed
 * types. A key never moves within an object, so in-place conversion can advance
 * by key even when a value changes its sort order. Stage object renames first
 * to support cycles (A -> B, B -> A). Never copy optimistic overrides: rebase
 * regenerates those exactly once after the position switch. */
export const upgradeReplica = Effect.fn("Replica.upgrade")(function* (
    tx: Transaction,
    options: UpgradeOptions
) {
    const { plan, name, views, namespace, blobs, parent, backend, custom } = options;
    const from = plan.from.ontology,
        ir = plan.module.ontology;
    const schemas = yield* checked("Invalid previous definition.", () => compileEffectSchemas(from));
    // A cached row cannot prove that it is still visible under a different policy.
    const scope = Table.make({ name: "authorization" });
    const keep =
        !from.policy &&
        !ir.policy &&
        scope.encode(from.user) === scope.encode(ir.user) &&
        scope.encode(from.context) === scope.encode(ir.context);
    const keepBase = new Set<string>();
    const rewrites: RowRewrite[] = [];
    const dropIndexes = Effect.fnUntraced(function* <A>(table: Table<A>) {
        for (const index of yield* tx.indexes(table)) yield* tx.dropIndex(table, index.name);
    });
    const pending: Array<() => Effect.Effect<void, OntologyStorageError | BlobStorageError | BackendError>> =
        [];
    const retention = Table.make<Member & { accessedAt: number }>({ name: name("retention") });
    const started = yield* Clock.currentTimeMillis;
    for (const type of keep ? from.objectTypes : []) {
        const source = type.name;
        const dest = plan.translateObjectType(source);
        if (!dest) continue;
        const renamed = dest !== source;
        if (!renamed) keepBase.add(source);
        if (!renamed && !plan.steps.some((step) => step.rewrites.includes(source))) continue;
        const target = views.get(dest)!;
        const step = plan.steps.length === 1 ? plan.steps[0]!.objects.get(source) : undefined;
        const rewrite = step && planRewrite(step);
        if (rewrite) {
            // Base rows and parent predictions stay in the same place. The new
            // codec can identify both encodings. Old projections cannot.
            yield* dropIndexes(target.base);
            if (target.inherited) yield* dropIndexes(target.inherited);
            const through = (yield* tx.lastKey(target.base)) ?? null;
            const inheritedThrough = target.inherited
                ? ((yield* tx.lastKey(target.inherited)) ?? null)
                : null;
            if (through !== null || inheritedThrough !== null)
                rewrites.push({ ...rewrite, through, inheritedThrough });
            continue;
        }
        const previous = cacheView(from, type, schemas, name, parent);
        const old = previous.view;
        const convert = (row: Value) => {
            const value = plan.migrateObject(source, row)!.value;
            for (const property of previous.encrypted) {
                const before = row[property] as Encrypted | undefined;
                const copy = before && cachedCopy(before);
                if (!copy) continue;
                const path = plan.translateProperty(source, [property]);
                if (!path) continue;
                const current = path.path[0]!;
                const after = value[current] as Encrypted | undefined;
                if (after && after.ciphertext === before.ciphertext)
                    value[current] = withCachedCopy(after, copy);
            }
            return value;
        };
        // Stage the prior spelling only for renames. Keep its exact codec, including
        // locally wrapped encrypted values and the parent-override envelope.
        const stage = Effect.fnUntraced(function* <A>(layer: string, table: Table<A>) {
            if (!renamed) return table;
            const staged = { ...table, name: name(`upgrade:${layer}:${source}`) };
            yield* pages(tx, table, (rows) => tx.putMany(staged, rows));
            return staged;
        });
        const base = yield* stage("base", old.base);
        const inherited = old.inherited && (yield* stage("parent", old.inherited));
        pending.push(() =>
            Effect.gen(function* () {
                yield* dropIndexes(target.base);
                if (target.inherited) yield* dropIndexes(target.inherited);
                const remember = (keys: readonly Key[]) =>
                    tx.putMany(
                        retention,
                        keys.map((key) => ({
                            key: JSON.stringify([dest, key]),
                            value: { objectType: dest, key, accessedAt: started },
                        }))
                    );
                yield* pages(tx, base, (rows) =>
                    Effect.gen(function* () {
                        const converted = yield* checked("Cannot migrate a cached object.", () =>
                            rows.map(({ key, value }) => ({ key, value: convert(value) }))
                        );
                        yield* tx.putMany(target.base, converted);
                        yield* options.retain(tx, dest, converted);
                        if (renamed) yield* remember(converted.map((row) => row.key));
                    })
                );
                if (renamed) yield* tx.clear(base);
                if (inherited && target.inherited) {
                    yield* pages(tx, inherited, (rows) =>
                        Effect.gen(function* () {
                            const converted = yield* checked("Cannot migrate an inherited prediction.", () =>
                                rows.map(({ key, value }): Row<Override<Value>> => ({
                                    key,
                                    value: value.deleted
                                        ? value
                                        : { deleted: false, value: convert(value.value) },
                                }))
                            );
                            yield* tx.putMany(target.inherited!, converted);
                            const keys = converted.map((row) => row.key);
                            const confirmed = new Map(
                                (yield* tx.getMany(target.base, keys)).map((r) => [r.key, r.value])
                            );
                            yield* options.retain(
                                tx,
                                dest,
                                converted.map(({ key, value }) => ({
                                    key,
                                    value: confirmed.get(key),
                                    additional: value.deleted ? undefined : value.value,
                                }))
                            );
                            if (renamed) yield* remember(keys);
                        })
                    );
                    if (renamed) yield* tx.clear(inherited);
                }
            })
        );
    }
    yield* resetReplicaHead(tx, {
        namespace,
        blobs,
        previousObjectTypes: from.objectTypes.map((type) => type.name),
        ir,
        keepBase,
    });
    if (from.objectTypes.some((type) => !keepBase.has(type.name))) {
        yield* pages(tx, retention, (rows) =>
            Effect.gen(function* () {
                for (const row of rows)
                    if (!keepBase.has(row.value.objectType)) yield* tx.delete(retention, row.key);
            })
        );
    }
    for (const write of pending) yield* write();
    yield* migratePins(tx, options, keep);
    if (!keep && parent) {
        // Do not expose previously visible submissions from other clients
        // under a new policy. Our own acceptance ledger remains in outbox.
        for (const part of ["parent-pending", "parent-completed"])
            yield* tx.clear(Table.make({ name: name(part) }));
    }
    yield* migrateActions(tx, name, plan, backend, custom);
    return rewrites;
});
