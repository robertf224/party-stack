import { BackendError } from "@party-stack/ontology-backend";
import { querySnapshots } from "@party-stack/ontology-backend/query";
import { Type, type Expression, type Query, type QueryDocument } from "@party-stack/ontology-spec";
import {
    and,
    eq,
    exists,
    field,
    inArray,
    input,
    selectField,
    sub,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { compareScalar, conjuncts, relationships } from "@party-stack/ontology-storage/query";
import { Effect, Stream } from "effect";
import { pinDefinitionKey, pinRecordKey, type PinRecord, type PinWrite } from "./systemOntology.js";
import type { ReplicaService } from "./service.js";
import type { ReplicaSources } from "./sources.js";
import type { Key } from "@party-stack/ontology-storage";

export type DownloadState = "pending" | "ready" | "missing" | "failed";
export interface PinSelection {
    /** A covered miss is distinguishable from a locally available entity. */
    readonly keys: ReadonlyMap<Key, DownloadState>;
    readonly errors: ReadonlyMap<Key, NonNullable<PinRecord["error"]>>;
}

interface SelectionOptions {
    /** Acquire independent root graphs when one slow or failed download
     * must not hold up the rest. The default batches all keys together. */
    readonly readiness?: "together" | "perRoot";
}
const invalid = (message: string) =>
    new BackendError({ kind: "InvalidRequest", retryable: false, operation: "pin", message });

/** EXISTS (p OR q) is the union of two positive semijoins. Distribute
 * just one disjunction, keeping filters shared by its arms. Never split a
 * negation or expand a product of disjunctions. */
function branches(query: Query): Query[] {
    if (!query.where) return [query];
    const terms = conjuncts(query.where);
    for (const term of terms) {
        const replace = (arm: Expression): Query => ({
            ...query,
            where: and(...terms.map((x) => (x === term ? arm : x))),
        });
        if (term.kind === "or" && term.value.expressions.every((arm) => arm.kind === "exists"))
            return term.value.expressions.map(replace);
        if (term.kind !== "exists") continue;
        const inner = term.value.query;
        if (!inner.where) continue;
        const filters = conjuncts(inner.where);
        const union = filters.find((x) => x.kind === "or");
        if (union)
            return union.value.expressions.map((arm) =>
                replace(exists({ ...inner, where: and(...filters.map((x) => (x === union ? arm : x))) }))
            );
    }
    return [query];
}

/** Retention is local to one replica. Prove each branch independently.
 * Only keys cross the boundary. Policy and bytes stay with the target. */
function plan(target: ReplicaService, pin: PinWrite, sources: ReplicaSources, options?: SelectionOptions) {
    const definitions = Object.fromEntries(Object.entries(sources).map(([key, source]) => [key, source.ir]));
    const first = pin.query.select[0];
    const issue = validateQueryDocument(target.ir, pin.query, { mode: "pin", sources: definitions })[0];
    if (issue) throw invalid(issue.message);
    if (
        pin.query.select.length !== 1 ||
        first?.kind !== "sub" ||
        first.value.cardinality !== "many" ||
        pin.query.inputs?.length ||
        Object.keys(pin.inputs ?? {}).length
    )
        throw invalid("Select one list of objects with a named source and no external parameters.");
    const { query } = first.value;
    const relations = branches(query).map((branch) => {
        const relation = relationships(target.ir, branch, definitions);
        const link = relation?.links[0];
        if (!relation || relation.links.length !== 1 || !link || link.rootKey !== relation.primaryKey)
            throw invalid("Every branch must match the target primary key by a positive EXISTS equality.");
        return { ...relation, link };
    });
    const relation = relations[0];
    const name = relation?.link.from.source.ontology;
    if (
        !name ||
        !Object.hasOwn(sources, name) ||
        !relation ||
        relations.some(({ link }) => link.from.source.ontology !== name) ||
        query.from.source.ontology ||
        query.page ||
        query.groupBy
    )
        throw invalid("Match an unwindowed target to a single named source.");
    const source = sources[name]!;
    const object = target.ir.objectTypes.find((o) => o.name === relation.objectType)!;
    const key = resolveType(target.ir, object.properties.find((p) => p.name === object.primaryKey)!.type);
    if (key.kind !== "string" && key.kind !== "integer")
        throw invalid("Expected a string or integer target key.");
    // No dynamic source capabilities or unrelated properties enter durable
    // storage. Both documents must validate in their independent scopes.
    const driver: QueryDocument = {
        select: relations.map(({ link }, index) =>
            sub("selection" + index, {
                from: { binding: link.from.binding, source: { objectType: link.from.source.objectType } },
                where: link.where,
                select: [selectField("key", field(link.from.binding, link.relatedKey))],
            })
        ),
    };
    const primary = field(query.from.binding, relation.primaryKey);
    const restrict = (predicate: Expression) => (relation.where ? and(relation.where, predicate) : predicate);
    const where = restrict(inArray(primary, input("ids")));
    const inputs = [{ name: "ids", displayName: "ids", type: Type.list({ elementType: key }) }];
    const independent = options?.readiness === "perRoot";
    const scalar = key.kind === "string" ? Type.string({}) : Type.integer({});
    const document: QueryDocument = {
        inputs: independent ? [{ name: "id", displayName: "id", type: scalar }] : inputs,
        select: [
            {
                ...first,
                value: {
                    ...first.value,
                    query: { ...query, where: independent ? restrict(eq(primary, input("id"))) : where },
                },
            },
        ],
    };
    const local: QueryDocument = {
        inputs,
        select: [
            sub("selection", {
                from: query.from,
                where,
                select: [selectField("key", primary)],
            }),
        ],
    };
    const failure =
        // The document's context belongs to the target. Moving a context
        // expression to a different principal would change its meaning.
        validateQueryDocument({ ...source.ir, context: undefined }, driver)[0] ??
        validateQueryDocument(target.ir, document, { mode: "pin" })[0];
    if (failure) throw invalid(failure.message);
    const definition = { name: pin.name, query: document, attachments: pin.attachments ?? "none" };
    const family = pinDefinitionKey(definition);
    const keys = (data: Record<string, unknown>) => {
        const distinct = new Set<Key>();
        for (const rows of Object.values(data) as { key?: Key }[][])
            for (const { key: value } of rows) if (value != null) distinct.add(value);
        return [...distinct].sort(compareScalar);
    };
    const install = Effect.fn("Replica.reconcilePin")(function* (
        data: Record<string, unknown>
    ): Effect.fn.Return<PinSelection, BackendError> {
        const ids = keys(data);
        const selected = new Set(ids);
        const pins = target.demand.pins;
        const previous = new Map((yield* pins.list).filter((p) => p.name === pin.name).map((p) => [p.id, p]));
        const current = new Map<Key, PinRecord>();
        const desired = new Set<string>();
        const set: PinWrite[] = [];
        for (const roots of independent ? ids.map((id) => [id]) : ids.length ? [ids] : []) {
            const record = { ...definition, inputs: independent ? { id: roots[0] } : { ids } };
            const id = pinRecordKey(record);
            desired.add(id);
            const match = previous.get(id);
            if (match) for (const root of roots) current.set(root, match);
            else set.push(record);
        }
        const retained = new Set<Key>();
        const remove: string[] = [];
        // Keep each complete, overlapping graph until its replacement is ready.
        // A crash here leaves ordinary pins, reconciled again on reopen.
        for (const entry of previous.values()) {
            let hold = false;
            if (entry.ready && entry.definition === family) {
                const roots = independent ? [entry.inputs.id] : entry.inputs.ids;
                if (Array.isArray(roots))
                    for (const id of roots as Key[]) {
                        if (!selected.has(id)) continue;
                        retained.add(id);
                        if (!current.get(id)?.ready) hold = true;
                    }
            }
            if (!desired.has(entry.id) && !hold) remove.push(entry.id);
        }
        if (set.length || remove.length) yield* pins.update({ set, remove });
        const present = retained.size
            ? new Set(keys(yield* target.query(local, { inputs: { ids }, readFrom: "local" })))
            : new Set<Key>();
        const states = new Map<Key, DownloadState>();
        const errors = new Map<Key, NonNullable<PinRecord["error"]>>();
        for (const id of ids) {
            const record = current.get(id);
            if (retained.has(id) && present.has(id)) states.set(id, "ready");
            else if (record?.ready) states.set(id, "missing");
            else if (record?.error) {
                states.set(id, "failed");
                errors.set(id, record.error);
            } else states.set(id, "pending");
        }
        return { keys: states, errors };
    });
    return { source, driver, install };
}

const prepare = (
    target: ReplicaService,
    pin: PinWrite,
    sources: ReplicaSources,
    options?: SelectionOptions
) =>
    Effect.try({
        try: () => plan(target, pin, sources, options),
        catch: (e) => (e instanceof BackendError ? e : invalid("Invalid joined pin.")),
    });

/** Re-evaluate after a change in either the driving query or pin inventory.
 * One owner controls this name. Use this form inside an existing automation. */
export const reconcilePin = Effect.fn("Replica.resolveSelection")(function* (
    target: ReplicaService,
    pin: PinWrite,
    sources: ReplicaSources,
    options?: SelectionOptions
) {
    const { source, driver, install } = yield* prepare(target, pin, sources, options);
    return yield* install(yield* source.query(driver));
});

/** A scoped subscription keeps one durable pin family in sync with another
 * replica. Pausing or closing never deletes the last installed content.
 * Reopen this stream to resume. Clear the family explicitly to uninstall. */
export function followPin(
    target: ReplicaService,
    pin: PinWrite,
    sources: ReplicaSources,
    options?: SelectionOptions
) {
    return Stream.unwrap(
        Effect.map(prepare(target, pin, sources, options), ({ source, driver, install }) =>
            querySnapshots(source.liveQuery(driver, { waitFor: "complete" })).pipe(
                Stream.zipLatest(target.demand.pins.changes),
                // An invalidation may temporarily weaken even a previously
                // complete snapshot. Never interpret that as a deletion.
                Stream.filter(([answer]) => answer.completeness === "complete"),
                Stream.mapEffect(([answer]) => install(answer.data))
            )
        )
    );
}
