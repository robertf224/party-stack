import { Effect } from "effect";
import { collectObjectAttachments } from "../blobs/index.js";
import { attachmentError, configurationError } from "../errors.js";
import { Table, field } from "../model.js";
import { compiledModel, definitionTable } from "../ontology/model.js";
import { keyCode } from "../query/evaluate.js";
import { indexKeys } from "../query/indexes.js";
import { prepareColumns } from "./columns.js";
import {
    catalog,
    checked,
    fence,
    fingerprint,
    installationOf,
    prepareInstallation,
    reserveHistory,
} from "./layout.js";
import type { BlobStorageService } from "../blobs/index.js";
import type { OntologyStorageError } from "../errors.js";
import type { Key, Row } from "../model.js";
import type { StorageModel } from "../ontology/model.js";
import type { TablesService, Transaction } from "../tables.js";
import type { Installation, ModuleRequest, Prepared } from "./layout.js";

interface RetiredTable {
    readonly table: string;
    readonly owner: string;
    readonly attachments: boolean;
    readonly generation: number;
}
const obsolete = (namespace: string) =>
    Table.make<RetiredTable>({ name: JSON.stringify(["ontology", namespace, "retired"]) });
export const store = (model: StorageModel, name: string) =>
    compiledModel(model).stores.get(model.objects[name]!)!;
const owner = (namespace: string, origin: string, key: Key) =>
    JSON.stringify(["object", namespace, origin, key]);

export interface ModuleInstallationOptions extends ModuleRequest {
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    /** Joins the activation transaction. No external IO here: a SQL transaction can retry. */
    readonly activate?: (
        tx: Transaction,
        installation: Installation,
        /** Previous physical reader, still valid inside this cutover. */
        source?: StorageModel
    ) => Effect.Effect<void, OntologyStorageError>;
}

export const writeRows = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    blobs: BlobStorageService | undefined,
    objectType: string,
    rows: readonly Row<Record<string, unknown>>[],
    deletes: readonly Key[] = []
) {
    const { model, plan } = prepared;
    const object = store(model, objectType);
    if (object.hasAttachments && !blobs)
        return yield* configurationError(
            "module",
            "Copying attachments requires the namespace's blob store."
        );
    if (rows.length) yield* tx.putMany(object.table, rows);
    if (deletes.length) {
        if (tx.deleteMany) yield* tx.deleteMany(object.table, deletes);
        else for (const key of deletes) yield* tx.delete(object.table, key);
    }
    if (object.hasAttachments && blobs) {
        const roots = yield* checked(() => [
            ...rows.map(({ key, value }) => ({
                owner: owner(model.namespace, object.owner, key),
                bytes: false,
                ids: collectObjectAttachments(plan.module.ontology, objectType, value).map(
                    (a) => a.attachment.id
                ),
            })),
            ...deletes.map((key) => ({
                owner: owner(model.namespace, object.owner, key),
                ids: [],
                bytes: false,
            })),
        ]);
        yield* blobs
            .in(tx)
            .retainMany(roots)
            .pipe(Effect.mapError((cause) => attachmentError("module.retain", cause)));
    }
});

export function copyTargets(prepared: Prepared) {
    const result = new Map<string, string>();
    for (const object of [...prepared.retired].sort()) {
        let current: string | undefined = object;
        for (const step of prepared.plan.steps) {
            current = step.objects.get(current)?.target.name;
            if (!current) break;
        }
        if (current) result.set(object, current);
    }
    return result;
}

export const copyPage = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    blobs: BlobStorageService | undefined,
    objectType: string,
    target: string,
    limit: number,
    after?: Key,
    through?: Key | null
) {
    if (through === null) return { count: 0, after: undefined };
    const source = store(prepared.source!, objectType);
    const page = yield* tx.keys(source.table, { limit, after });
    const keys = through === undefined ? page : page.filter((k) => keyCode(k) <= keyCode(through));
    if (!keys.length) return { count: 0, after: undefined };
    const rows = yield* tx.getMany(source.table, keys);
    const converted = yield* checked(() =>
        rows.map(({ key, value }) => ({
            key,
            value: prepared.plan.migrateObject(objectType, value)!.value,
        }))
    );
    yield* writeRows(tx, prepared, blobs, target, converted);
    return {
        count: keys.length,
        after: keys.length === limit && keys.at(-1) !== through ? keys.at(-1) : undefined,
    };
});

/** A compound access path can also accelerate its first key on single-field stores.
 * The complete order and range are still applied by the query executor. */
export const installIndexes = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    staging = false
) {
    const { model, source, previous, state } = prepared;
    const physical = (name: string) => JSON.stringify(["module", name]);
    const unchanged = new Set<string>();
    const renamed = new Set<string>();
    if (source && !staging)
        for (const objectType of Object.keys(source.objects)) {
            if (
                prepared.retired.includes(objectType) ||
                !prepared.plan.steps.some((step) => step.rewrites.includes(objectType))
            )
                continue;
            renamed.add(objectType);
            const table = store(model, objectType).table;
            // Discard automatic projections through an obsolete path. Rebind
            // explicit indexes (including uniqueness) using the original field ID.
            for (const index of yield* tx.indexes(table)) {
                if (
                    previous?.indexes.some(
                        (i) => i.objectType === objectType && physical(i.name) === index.name
                    )
                )
                    continue;
                const target = prepared.plan.translateProperty(objectType, index.field.path);
                if (!target || target.path[0] === index.field.path[0]) continue;
                yield* tx.dropIndex(table, index.name);
                if (!index.usage) yield* tx.ensureIndex(table, { ...index, field: field(...target.path) });
            }
        }
    const wanted = new Map(state.indexes.map((i) => [i.name, i]));
    if (!staging)
        for (const old of previous?.indexes ?? []) {
            const next = wanted.get(old.name);
            if (
                !prepared.retired.includes(old.objectType) &&
                !renamed.has(old.objectType) &&
                next &&
                fingerprint(next) === fingerprint(old)
            ) {
                unchanged.add(old.name);
                continue;
            }
            const object = store(source!, old.objectType);
            if (!prepared.retired.includes(old.objectType))
                yield* tx.dropIndex(object.table, physical(old.name));
        }
    const active =
        staging && source
            ? new Set([...compiledModel(source).stores.values()].map((s) => s.table.name))
            : undefined;
    for (const index of state.indexes) {
        if (unchanged.has(index.name)) continue;
        const object = store(model, index.objectType);
        if (active?.has(object.table.name)) continue;
        const { property, size } = indexKeys(index)[0]!;
        yield* tx.ensureIndex(object.table, {
            name: physical(index.name),
            field: field(property),
            ...(index.kind === "membership" && { multiEntry: true }),
            ...(size && { size: true }),
        });
    }
});

export const publish = Effect.fnUntraced(function* (
    tx: Transaction,
    prepared: Prepared,
    options: Omit<ModuleInstallationOptions, "tables">
) {
    const { source, retired, model, state, previous } = prepared;
    const namespace = model.namespace;
    if (source)
        for (const name of retired) {
            const old = store(source, name);
            yield* tx.put(obsolete(namespace), old.table.name, {
                table: old.table.name,
                owner: old.owner,
                attachments: old.hasAttachments,
                generation: previous?.layout.generation ?? 0,
            });
        }
    const compiled = compiledModel(model);
    if (tx.prepareTables) yield* tx.prepareTables([...compiled.stores.values()].map((s) => s.table));
    yield* prepareColumns(tx, prepared);
    yield* installIndexes(tx, prepared);
    yield* tx.put(compiled.stamp, "definition", { signature: compiled.signature });
    yield* tx.put(catalog(namespace), "active", state);
    if (options.activate) yield* options.activate(tx, installationOf(prepared), source);
});

/** Offline installation. The copy, access paths, layout switch and owner bookkeeping
 * share a transaction. A failed conversion or activation leaves every old reader usable. */
export const installModule = Effect.fn("Module.install")(function* (
    options: ModuleInstallationOptions
): Effect.fn.Return<Installation, OntologyStorageError> {
    return yield* options.tables.transaction((tx) => installModuleIn(tx, options));
});

/** Same installer in a caller-owned write transaction. The caller can reserve a
 * command identity and publish its durable receipt with the new revision. */
export const installModuleIn = Effect.fn("Module.installIn")(function* (
    tx: Transaction,
    options: Omit<ModuleInstallationOptions, "tables">
): Effect.fn.Return<Installation, OntologyStorageError> {
    const { blobs } = options;
    const prepared = yield* prepareInstallation(tx, options);
    if (!prepared.changed) return installationOf(prepared);
    yield* fence(tx, prepared);
    yield* reserveHistory(tx, prepared);
    yield* prepareColumns(tx, prepared, true);
    for (const [object, target] of copyTargets(prepared)) {
        let after: Key | undefined;
        do {
            after = (yield* copyPage(tx, prepared, blobs, object, target, 256, after)).after;
        } while (after !== undefined);
    }
    yield* publish(tx, prepared, options);
    return installationOf(prepared);
});

/** Detect a prior installation without initializing storage or registering
 * maintenance. Includes pre-release stores that can be adopted on open. */
export const hasOntologyStorage = (tables: TablesService, namespace: string) =>
    Effect.map(tables.get(definitionTable(namespace), "definition"), Boolean);

export const readModuleState = (tables: TablesService, namespace: string) =>
    tables.get(catalog(namespace), "active");

/** Old readers use the current layout through their compatibility views. Physical
 * data stays available until the host explicitly retires a superseded generation. */
export const retireLayouts = Effect.fn("Module.retire")(function* (options: {
    namespace: string;
    tables: TablesService;
    throughGeneration: number;
    blobs?: BlobStorageService;
}) {
    const { namespace, tables, throughGeneration, blobs } = options;
    return yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            const current = yield* tx.get(catalog(namespace), "active", { forUpdate: true });
            if (
                !current ||
                !Number.isSafeInteger(throughGeneration) ||
                throughGeneration < 0 ||
                throughGeneration >= current.layout.generation
            )
                return yield* configurationError("module", "Only superseded generations may be retired.");
            const retired = obsolete(namespace);
            let count = 0;
            for (const { key, value } of yield* tx.query(retired)) {
                if (value.generation > throughGeneration) continue;
                if (Object.values(current.layout.objects).some((obj) => obj.table === value.table))
                    return yield* configurationError("module", "A retired table is still active.");
                const table = Table.make({ name: value.table });
                if (value.attachments) {
                    if (!blobs)
                        return yield* configurationError(
                            "module",
                            "Retiring attachments requires the namespace's blob store."
                        );
                    const roots = blobs.in(tx);
                    for (const pk of yield* tx.keys(table))
                        yield* roots
                            .release(owner(namespace, value.owner, pk))
                            .pipe(Effect.mapError((cause) => attachmentError("module.release", cause)));
                }
                for (const { name } of yield* tx.indexes(table)) yield* tx.dropIndex(table, name);
                yield* tx.clear(table);
                if (tx.dropColumns) yield* tx.dropColumns(value.table);
                yield* tx.delete(retired, key);
                count++;
            }
            return count;
        })
    );
});
