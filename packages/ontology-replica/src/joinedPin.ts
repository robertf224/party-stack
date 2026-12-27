import { BackendError } from "@party-stack/ontology-backend";
import { querySnapshots } from "@party-stack/ontology-backend/query";
import { Type, type QueryDocument } from "@party-stack/ontology-spec";
import {
    field,
    inArray,
    input,
    selectField,
    sub,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { compareScalar, relationships } from "@party-stack/ontology-storage/query";
import { Effect, Stream } from "effect";
import { pinDefinitionKey, pinRecordKey, type PinRecord, type PinWrite } from "./systemOntology.js";
import type { ReplicaService } from "./service.js";
import type { ReplicaSources } from "./sources.js";
import type { Key } from "@party-stack/ontology-storage";

export type DownloadState = "pending" | "ready" | "missing" | "failed";
export interface PinSelection {
    /** A covered miss is distinguishable from a locally available entity. */
    readonly keys: ReadonlyMap<Key, DownloadState>;
    readonly error?: PinRecord["error"];
}
const invalid = (message: string) =>
    new BackendError({ kind: "InvalidRequest", retryable: false, operation: "pin", message });

/** Retention is local to one replica. Split a positive equality using the
 * query planner's own proof. Only the key set crosses the boundary. All
 * policy and nested byte selections remain with the destination. */
function plan(target: ReplicaService, pin: PinWrite, sources: ReplicaSources) {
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
    const relation = relationships(target.ir, query, definitions);
    const link = relation?.links[0];
    const name = link?.from.source.ontology;
    if (
        !name ||
        !Object.hasOwn(sources, name) ||
        !relation ||
        relation.links.length !== 1 ||
        !link ||
        link.rootKey !== relation.primaryKey ||
        query.from.source.ontology ||
        query.page ||
        query.groupBy
    )
        throw invalid("Match the target primary key with a single positive EXISTS equality.");
    const source = sources[name]!;
    const object = target.ir.objectTypes.find((o) => o.name === relation.objectType)!;
    const key = resolveType(target.ir, object.properties.find((p) => p.name === object.primaryKey)!.type);
    if (key.kind !== "string" && key.kind !== "integer")
        throw invalid("Expected a string or integer target key.");
    // No dynamic source capabilities or unrelated properties enter durable
    // storage. Both documents must validate in their independent scopes.
    const driver: QueryDocument = {
        select: [
            sub("selection", {
                from: { binding: link.from.binding, source: { objectType: link.from.source.objectType } },
                where: link.where,
                select: [selectField("key", field(link.from.binding, link.relatedKey))],
            }),
        ],
    };
    const primary = field(query.from.binding, relation.primaryKey);
    const membership = inArray(primary, input("ids"));
    const where = relation.where
        ? { kind: "and" as const, value: { expressions: [relation.where, membership] } }
        : membership;
    const document: QueryDocument = {
        inputs: [{ name: "ids", displayName: "ids", type: Type.list({ elementType: key }) }],
        select: [{ ...first, value: { ...first.value, query: { ...query, where } } }],
    };
    const local: QueryDocument = {
        inputs: document.inputs,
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
        for (const { key: value } of data.selection as { key?: Key }[])
            if (value != null) distinct.add(value);
        return [...distinct].sort(compareScalar);
    };
    const install = Effect.fn("Replica.reconcilePin")(function* (
        data: Record<string, unknown>
    ): Effect.fn.Return<PinSelection, BackendError> {
        const ids = keys(data);
        const selected = new Set(ids);
        const record = { ...definition, inputs: { ids } };
        const desired = ids.length ? pinRecordKey(record) : undefined;
        const pins = target.demand.pins;
        const previous = (yield* pins.list).filter((row) => row.name === pin.name);
        const current = previous.find((row) => row.id === desired);
        const retained = new Set<Key>();
        const remove: string[] = [];
        // Keep the last complete, overlapping content during replacement.
        // A crash here leaves two ordinary pins, reconciled again on reopen.
        for (const entry of previous) {
            let overlap = false;
            if (entry.ready && entry.definition === family && Array.isArray(entry.inputs.ids)) {
                for (const id of entry.inputs.ids as Key[])
                    if (selected.has(id)) {
                        overlap = true;
                        retained.add(id);
                    }
            }
            if (entry.id !== desired && (current?.ready || !overlap)) remove.push(entry.id);
        }
        const set = desired && !current ? [record] : [];
        if (set.length || remove.length) yield* pins.update({ set, remove });
        const present = retained.size
            ? new Set(keys(yield* target.query(local, { inputs: record.inputs, readFrom: "local" })))
            : new Set<Key>();
        const states = new Map<Key, DownloadState>();
        for (const id of ids)
            states.set(
                id,
                retained.has(id) && present.has(id)
                    ? "ready"
                    : current?.ready
                      ? "missing"
                      : current?.error
                        ? "failed"
                        : "pending"
            );
        return { keys: states, ...(current?.error && { error: current.error }) };
    });
    return { source, driver, install };
}

const prepare = (target: ReplicaService, pin: PinWrite, sources: ReplicaSources) =>
    Effect.try({
        try: () => plan(target, pin, sources),
        catch: (e) => (e instanceof BackendError ? e : invalid("Invalid joined pin.")),
    });

/** Re-evaluate after a change in either the driving query or pin inventory.
 * One owner controls this name. Use this form inside an existing automation. */
export const reconcilePin = Effect.fn("Replica.resolveSelection")(function* (
    target: ReplicaService,
    pin: PinWrite,
    sources: ReplicaSources
) {
    const { source, driver, install } = yield* prepare(target, pin, sources);
    return yield* install(yield* source.query(driver));
});

/** A scoped subscription keeps one durable pin family in sync with another
 * replica. Pausing or closing never deletes the last installed content.
 * Reopen this stream to resume. Clear the family explicitly to uninstall. */
export function followPin(target: ReplicaService, pin: PinWrite, sources: ReplicaSources) {
    return Stream.unwrap(
        Effect.map(prepare(target, pin, sources), ({ source, driver, install }) =>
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
