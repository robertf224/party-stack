import { resolveQuerySources, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { and, eq, field, inArray, type Scalar, type Key } from "@party-stack/ontology-storage";
import {
    batchCorrelation,
    correlationBatchSize,
    correlatedChanges,
    orderedChanges,
} from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { boundedInput, exactInput, type BoundedInput } from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { LiveQueryChange } from "./queryChanges.js";
import type { QueryInput, Entity } from "./queryInput.js";
import type { ReplicaService } from "./service.js";
import type { BackendError, ReadLimits } from "@party-stack/ontology-backend";
import type { OntologyIR, QueryDocument, QuerySelection } from "@party-stack/ontology-spec";

type Read = (request: BoundedInput) => Effect.Effect<QueryInput, BackendError>;
type Selection = Extract<QuerySelection, { kind: "sub" }>;
type Roots = Readonly<Record<string, LiveQueryChange>>;
export type IncrementalQuery = (read: Read) => Effect.Effect<() => Roots, BackendError>;

// A general equality can compare structs and lists as well. The indexed
// join needs to know both sides can be faithfully keyed *before* subscribing.
function scalar(ir: OntologyIR, name: string, path: readonly string[]) {
    if (path.length !== 1) return false;
    const type = ir.objectTypes.find((t) => t.name === name);
    let value = type?.properties.find((p) => p.name === path[0])?.type;
    while (value?.kind === "optional") value = value.value.type;
    return (
        value &&
        ["string", "integer", "float", "double", "boolean", "date", "timestamp", "objectReference"].includes(
            value.kind
        )
    );
}

/** A join is still an ordinary replica read: use the snapshot planner's
 * correlation rule and chunk size. Only an independent child window needs
 * its own scan. Looking up one primary key per parent is already bounded. */
const relationship = Effect.fnUntraced(function* (
    replica: Pick<ReplicaService, "ir" | "context">,
    binding: string,
    parent: string,
    selection: Selection,
    settings: LiveQueryOptions,
    limits: ReadLimits | undefined
) {
    const { name, query, cardinality } = selection.value;
    const correlation = batchCorrelation(query, true);
    if (!correlation || correlation.parentBinding !== binding) return;
    if (
        !scalar(replica.ir, parent, correlation.parentPath) ||
        !query.from.source.objectType ||
        !scalar(replica.ir, query.from.source.objectType, correlation.path) ||
        query.orderBy?.some(
            ({ expression: e }) =>
                e.kind !== "getAt" ||
                e.value.source.kind !== "localReference" ||
                e.value.source.value.name !== query.from.binding
        )
    )
        return;
    const project = projectFields(query.select, query.from.binding);
    if (!project) return;
    const compiled = yield* exactInput(replica, { ...query, where: correlation.residual });
    if (!compiled) return;
    const { objectType, query: filter } = compiled;
    const pk = replica.ir.objectTypes.find((t) => t.name === objectType)!.primaryKey;
    if (
        cardinality === "one" &&
        filter?.limit !== 1 &&
        (correlation.path.length !== 1 || correlation.path[0] !== pk)
    )
        return;
    const foreign = field(...correlation.path);
    const named =
        foreign.path.length === 1 && foreign.path[0] === pk && !filter?.offset && filter?.limit !== 0;
    const perParent = !named && (filter?.limit !== undefined || filter?.offset !== undefined);
    const state = correlatedChanges<Entity, Entity>(
        field(...correlation.parentPath),
        foreign,
        filter ?? {},
        (row, previous) => project(row.value, previous)
    );
    // Keep key batches stable. Deleting the first key in a large result
    // must not shift every later batch and reopen all of its watches.
    type Batch = Map<string, Scalar>;
    const byKey = new Map<string, Batch>();
    const room = new Set<Batch>();
    type Partition = { keys: string[]; request: BoundedInput; input?: QueryInput };
    const active = new Map<Batch, Partition>();
    let partitions: Partition[] = [];
    function bind(input: QueryInput) {
        const { added, removed } = state.parents(input.current, input.before.keys());
        if (!added.size && !removed.length) return;
        const dirty = new Set<Batch>();
        for (const key of removed) {
            const batch = byKey.get(key)!;
            byKey.delete(key);
            batch.delete(key);
            dirty.add(batch);
            room.add(batch);
        }
        const size = perParent ? 1 : correlationBatchSize;
        for (const [key, value] of added) {
            const batch = room.values().next().value ?? new Map<string, Scalar>();
            batch.set(key, value);
            dirty.add(batch);
            byKey.set(key, batch);
            if (batch.size === size) room.delete(batch);
            else room.add(batch);
        }
        for (const batch of dirty) {
            if (!batch.size) {
                active.delete(batch);
                room.delete(batch);
                continue;
            }
            const values = [...batch.values()];
            const keys = batch.size === 1 ? eq(foreign, values[0]) : inArray(foreign, values);
            const where = filter?.where ? and(keys, filter.where) : keys;
            const scan = { objectType, query: batch.size === 1 ? { ...filter, where } : { where } };
            active.set(batch, { keys: [...batch.keys()], request: boundedInput(scan, pk, settings, limits) });
        }
        partitions = [...active.values()];
    }
    function apply(inputs: readonly QueryInput[], dirty: Set<Key>) {
        const invalidate = (key: Key) => dirty.add(key);
        for (const [i, part] of partitions.entries()) {
            const input = inputs[i]!;
            if (input !== part.input) {
                state.replace(part.keys, input.current.values(), invalidate);
                part.input = input;
            } else if (input.before.size) state.update(input.current, input.before, invalidate);
        }
    }
    const select = (key: Key) => {
        const values = state.read(key);
        if (cardinality === "many") return values;
        return values[0];
    };
    return {
        name,
        bind,
        apply,
        select,
        read: (read: Read) => Effect.forEach(partitions, (p) => read(p.request), { concurrency: 16 }),
    };
});

export const correlatedQuery = Effect.fnUntraced(function* (
    replica: Pick<ReplicaService, "ir" | "context">,
    document: QueryDocument,
    settings: LiveQueryOptions,
    limits?: ReadLimits
): Effect.fn.Return<IncrementalQuery | undefined, BackendError> {
    if (document.select.length !== 1 || document.inputs?.length || settings.inputs) return;
    const raw = document.select[0]!;
    if (
        raw.kind !== "sub" ||
        raw.value.cardinality !== "many" ||
        !raw.value.query.select.some((s) => s.kind === "sub")
    )
        return;
    if (validateQueryDocument(replica.ir, document).length) return;
    const item = resolveQuerySources(replica.ir, document).select[0]!;
    if (item.kind !== "sub") return;
    const { query, name } = item.value;
    const { select, from } = query;
    const project = projectFields(
        select.filter((item) => item.kind !== "sub"),
        from.binding
    );
    if (!project) return;
    const root = yield* exactInput(replica, query);
    if (!root) return;
    const pk = replica.ir.objectTypes.find((t) => t.name === root.objectType)!.primaryKey;
    const request = boundedInput(root, pk, settings, limits);
    const children = [];
    for (const part of select) {
        if (part.kind !== "sub") continue;
        const link = yield* relationship(replica, from.binding, root.objectType, part, settings, limits);
        if (!link) return;
        children.push(link);
    }
    const mappings = children;
    const result = orderedChanges<Entity, Entity>(root.query ?? {}, (row, previous) => {
        const base = project(row.value, previous);
        let next = base;
        for (const link of mappings) {
            const value = link.select(row.key);
            if (previous && value === previous[link.name]) continue;
            if (next === previous) next = Object.assign(Object.create(null), next);
            next[link.name] = value;
        }
        return next;
    });
    let started = false;
    return Effect.fnUntraced(function* (read: Read) {
        const parents = yield* read(request);
        for (const link of mappings) link.bind(parents);
        const inputs = yield* Effect.forEach(mappings, (link) => link.read(read), {
            concurrency: "unbounded",
        });
        return (): Roots => {
            const dirty = new Set(parents.before.keys());
            mappings.forEach((link, i) => link.apply(inputs[i]!, dirty));
            if (!started) {
                started = true;
                return { [name]: { kind: "rows", ...result.start(parents.snapshot()) } };
            }
            const rows = [],
                removed = [];
            for (const key of dirty) {
                const row = parents.current.get(key);
                if (row) rows.push(row);
                else removed.push(key);
            }
            const delta = result.update(rows, removed);
            return delta.rows.length || delta.removed.length ? { [name]: { kind: "rows", ...delta } } : {};
        };
    });
});
