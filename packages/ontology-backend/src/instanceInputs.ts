import { SourcedOntologyReference, SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { containsOntologyReference, containsEgressReference } from "@party-stack/ontology-storage";
import { moduleFingerprint, moduleFields } from "@party-stack/ontology-storage/module";
import { beforeCommitBatch, Table, type Key, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect, Schema } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { handleFields, type ChangeTarget } from "./handleFields.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { ModuleInterface, OntologyIR, OntologyReference } from "@party-stack/ontology-spec";

type Values = Readonly<Record<string, unknown>>;
type Identity = Pick<OntologyReference, "ontology" | "id">;
export type InstanceParameters = ReadonlyMap<
    string,
    {
        readonly inputs: ModuleInterface;
        /** Validate on allocation, on open and when using a retained instance. */
        readonly check?: (values: Values) => Effect.Effect<void, BackendError>;
    }
>;
const invalid = () =>
    new BackendError({
        operation: "createOntology",
        kind: "InvalidRequest",
        message: "Invalid instance inputs.",
        retryable: false,
    });
const unavailable = () =>
    new BackendError({
        operation: "ontology.open",
        kind: "NotFound",
        message: "Instance unavailable.",
        retryable: false,
    });
const storage = (e: unknown) => classifyBackendFailure("storage", e);

function compile(declaration: ModuleInterface) {
    const { names, fields, verify } = moduleFields(declaration, "imports");
    const resources = fields.filter(
        (f) => f.type.kind === "egressReference" || f.type.kind === "ontologyReference"
    );
    const version = moduleFingerprint(declaration);
    function parse(input: unknown) {
        if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
        const values: Record<string, unknown> = Object.create(null);
        for (const [key, x] of Object.entries(input)) {
            if (!names.has(key)) throw invalid();
            values[key] = x;
        }
        const handles = resources.map(({ name, type }) => {
            const ref =
                type.kind === "ontologyReference"
                    ? Schema.decodeUnknownSync(SourcedOntologyReference)(values[name])
                    : Schema.decodeUnknownSync(SourcedEgressReference)(values[name]);
            if (
                type.kind === "ontologyReference" &&
                (!("ontology" in ref) || ref.ontology !== type.value.ontology)
            )
                throw invalid();
            delete values[name];
            return { name, ref };
        });
        const decoded = verify(values);
        if (decoded._tag === "None") throw invalid();
        return { values: decoded.value, handles };
    }
    return { version, parse };
}

/** Private to an authority. Only immutable parameter values and verified property
 * locators are stored. Neither an open HTTP client nor a user's credentials survive
 * the transaction. Stored locators must be reauthorized on every open and use. */
export function instanceInputs(
    ir: OntologyIR,
    tables: TablesService,
    namespace: string,
    parameters: InstanceParameters | undefined,
    tx: OwnedReadTransaction,
    dataGeneration: number
) {
    const bindings = Table.make<{ version: string; inputs: Values; owners?: number }>({
        name: JSON.stringify(["backend", namespace, "instances"]),
    });
    const schemas = new Map(
        Array.from(parameters ?? [], ([name, value]) => [
            name,
            { ...compile(value.inputs), check: value.check },
        ])
    );
    const key = (ref: Identity) => JSON.stringify([ref.ontology, ref.id]);
    // Keep the input record once, even when the reference occurs in several
    // objects or at multiple paths in a list. A receipt or journal entry
    // cannot be opened and is never a root.
    const owners = Table.make<string[]>({ name: JSON.stringify(["backend", namespace, "instanceOwners"]) });
    const state = Table.make<string>({ name: JSON.stringify(["backend", namespace, "instanceIndex"]) });
    const fields = handleFields(ir, "ontologyReference", schemas);
    const roots = (name: string, row?: Record<string, unknown>) => {
        const found = new Set<string>();
        for (const { item } of fields.get(name)?.(row) ?? []) {
            const ref = item as Identity; // The row was decoded by this object's schema.
            if (schemas.has(ref.ontology)) found.add(key(ref));
        }
        return [...found].sort();
    };
    const owner = (type: string, id: Key) => JSON.stringify([type, id]);
    // Legacy inputs predate ownership tracking. A destructive migration can
    // also remove roots outside the writer. Rebuild once, in bounded pages,
    // before accepting writes against a different shape or generation.
    const initialize = Effect.gen(function* () {
        if (!parameters) return;
        const version = moduleFingerprint([
            dataGeneration,
            [...schemas.keys()].sort(),
            ir.types,
            ir.objectTypes
                .filter((o) => fields.has(o.name))
                .map((o) => [o.name, o.primaryKey, o.properties.map((p) => [p.name, p.type])]),
        ]);
        const previous = yield* tables.get(state, "version", { forUpdate: true });
        if (previous === version) return;
        const hasInputs = (yield* tables.keys(bindings, { limit: 1 })).length > 0;
        if (!schemas.size && !previous && !hasInputs) return;
        if (previous) yield* tables.clear(owners);
        if (hasInputs) {
            const counts = new Map<string, number>();
            const limit = 256;
            for (const name of fields.keys()) {
                let after: Key | undefined;
                for (;;) {
                    const rows = yield* tx.loadSubset(name, {
                        limit,
                        ...(after !== undefined && { after: { key: after, values: [] } }),
                    });
                    const batch = [];
                    for (const row of rows) {
                        const refs = roots(name, row.value);
                        if (!refs.length) continue;
                        for (const ref of refs) counts.set(ref, (counts.get(ref) ?? 0) + 1);
                        batch.push({ key: owner(name, row.key), value: refs });
                    }
                    if (batch.length) yield* tables.putMany(owners, batch);
                    if (rows.length < limit) break;
                    after = rows[rows.length - 1]!.key;
                }
            }
            let after: Key | undefined;
            for (;;) {
                const page = yield* tables.keys(bindings, { limit, after });
                for (const id of page) {
                    const count = counts.get(String(id));
                    if (!count) yield* tables.delete(bindings, id);
                    else {
                        const original = yield* tables.get(bindings, id, { forUpdate: true });
                        if (original && original.owners !== count)
                            yield* tables.put(bindings, id, { ...original, owners: count });
                    }
                }
                if (page.length < limit) break;
                after = page[page.length - 1];
            }
        }
        yield* tables.put(state, "version", version);
    });
    // The same physical commit may contain multiple joined actions. Fold
    // their final owner sets before collecting, so moving a reference works
    // in either write order. Only changed owners touch the reverse index.
    const pending = beforeCommitBatch<string | ReadonlyMap<string, ChangeTarget>>(tables, (entries) =>
        Effect.gen(function* () {
            const changes = new Map<string, ChangeTarget>();
            const delta = new Map<string, number>();
            for (const entry of entries) {
                if (typeof entry === "string") delta.set(entry, 0); // also retire unretained allocations
                else
                    for (const change of entry.values()) {
                        if (fields.has(change.objectType))
                            changes.set(owner(change.objectType, change.key), change);
                    }
            }
            for (const [id, change] of changes) {
                const old = (yield* tables.get(owners, id, { forUpdate: true })) ?? [];
                const current = roots(change.objectType, yield* tx.get(change.objectType, change.key));
                if (old.length === current.length && old.every((ref, i) => ref === current[i])) continue;
                for (const ref of old) delta.set(ref, (delta.get(ref) ?? 0) - 1);
                for (const ref of current) delta.set(ref, (delta.get(ref) ?? 0) + 1);
                if (current.length) yield* tables.put(owners, id, current);
                else yield* tables.delete(owners, id);
            }
            for (const id of [...delta.keys()].sort()) {
                const record = yield* tables.get(bindings, id, { forUpdate: true });
                if (!record) continue; // a dangling handle cannot recreate inputs
                const count = (record.owners ?? 0) + delta.get(id)!;
                if (!Number.isSafeInteger(count) || count < 0) return yield* invalid();
                if (!count) yield* tables.delete(bindings, id);
                else if (record.owners !== count)
                    yield* tables.put(bindings, id, { ...record, owners: count });
            }
        })
    );
    const reconcile = (changes: ReadonlyMap<string, ChangeTarget>) => {
        if (!fields.size || !changes.size) return Effect.void;
        return Effect.flatMap(pending(changes), (enlisted) =>
            enlisted ? Effect.void : Effect.fail(invalid())
        );
    };

    const create = (tx: OwnedReadTransaction) =>
        Effect.fnUntraced(function* (ref: Identity, input: unknown) {
            const schema = schemas.get(ref.ontology);
            if (!schema) {
                if (input !== undefined) return yield* invalid();
                return;
            }
            const { values, handles } = yield* Effect.try({ try: () => schema.parse(input), catch: invalid });
            if (schema.check) yield* schema.check(values);
            for (const { ref: handle } of handles) {
                const { objectType, property, primaryKey } = handle.source;
                const target = ir.objectTypes
                    .find((o) => o.name === objectType)
                    ?.properties.find((f) => f.name === property);
                if (!target) return yield* invalid();
                const row = yield* (
                    tx.referenceRow?.(objectType, primaryKey, ir) ?? tx.get(objectType, primaryKey)
                );
                if (
                    !row ||
                    !Object.hasOwn(row, property) ||
                    !("ontology" in handle
                        ? containsOntologyReference(ir, target.type, row[property], handle)
                        : containsEgressReference(ir, target.type, row[property], handle))
                )
                    return yield* invalid();
            }
            const inputs = { ...values, ...Object.fromEntries(handles.map(({ name, ref }) => [name, ref])) };
            const id = key(ref);
            if (
                !(yield* pending(id)) ||
                !(yield* tables
                    .insert(bindings, id, { version: schema.version, inputs, owners: 0 })
                    .pipe(Effect.mapError(storage)))
            )
                return yield* invalid();
        });
    const read = Effect.fnUntraced(function* (ref: Identity) {
        const schema = schemas.get(ref.ontology);
        if (!schema) return;
        const record = yield* tables.get(bindings, key(ref)).pipe(Effect.mapError(storage));
        if (!record || record.version !== schema.version) return yield* unavailable();
        const inputs = yield* Effect.try({ try: () => schema.parse(record.inputs), catch: unavailable });
        // Retained activations must also lose access. Restoring the same
        // public value after its last owner disappeared cannot reconstruct
        // the private arguments of the old activation.
        const check = Effect.gen(function* () {
            const current = yield* tables.get(bindings, key(ref)).pipe(Effect.mapError(storage));
            if (current?.version !== record.version) return yield* unavailable();
            if (schema.check) yield* schema.check(inputs.values);
        });
        return { ...inputs, check };
    });
    return { create, read, initialize, reconcile };
}
