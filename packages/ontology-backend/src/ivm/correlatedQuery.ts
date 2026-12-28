import {
    and as conjunction,
    resolveQuerySources,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { and, eq, field, inArray, type Scalar, type Key } from "@party-stack/ontology-storage";
import {
    batchCorrelation,
    correlationBatchSize,
    conjuncts,
    existenceChanges,
    correlatedChanges,
    orderedChanges,
} from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import {
    boundedInput,
    inputBinding,
    exactInput,
    prepareInputs,
    type InputPlan,
    type BoundedInput,
} from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { BackendError, ReadLimits } from "../index.js";
import type { InputSource, PlanOptions } from "./inputPlan.js";
import type { SourceRow, QueryInput, Entity, IncrementalQuery, Read, Roots } from "./queryInput.js";
import type {
    Expression,
    OntologyIR,
    Query,
    QueryDocument,
    QuerySelection,
} from "@party-stack/ontology-spec";

type Selection = Extract<QuerySelection, { kind: "sub" }>;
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

function join(parentIr: OntologyIR, ir: OntologyIR, binding: string, parent: string, query: Query) {
    const correlation = batchCorrelation(query, true);
    if (
        !correlation ||
        correlation.parentBinding !== binding ||
        !scalar(parentIr, parent, correlation.parentPath) ||
        !query.from.source.objectType ||
        !scalar(ir, query.from.source.objectType, correlation.path)
    )
        return;
    return correlation;
}

// A local semijoin maintains both sides from resident rows. Remote reads
// keep the snapshot planner's direction, stop conditions and read budget.
function conditions(where: Expression | undefined) {
    if (!where) return;
    const predicates: Expression[] = [];
    const filters: { query: Query; negative: boolean }[] = [];
    for (const term of conjuncts(where)) {
        const negative = term.kind === "not";
        const test = negative ? term.value.expression : term;
        if (test.kind === "exists" && test.value.flip !== undefined) return;
        if (test.kind === "exists") filters.push({ query: test.value.query, negative });
        else predicates.push(term);
    }
    if (filters.length) return { filters, where: predicates.length ? conjunction(...predicates) : undefined };
}

/** A join is still an ordinary replica read: use the snapshot planner's
 * correlation rule and chunk size. Only an independent child window needs
 * its own scan. Looking up one primary key per parent is already bounded. */
const relationship = Effect.fnUntraced(function* (
    source: InputSource,
    parentIr: OntologyIR,
    binding: string,
    parent: string,
    selection: Selection,
    executor: InputPlan,
    limits?: ReadLimits
) {
    const { name, query, cardinality } = selection.value;
    const input = inputBinding(source, query.from.source.ontology, limits);
    const correlation = join(parentIr, input.ir, binding, parent, query);
    if (!correlation) return;
    const project = projectFields(query.select, query.from.binding);
    if (!project) return;
    const compiled = yield* exactInput(executor, { ...query, where: correlation.residual });
    if (!compiled) return;
    const { objectType, query: filter } = compiled;
    const pk = input.ir.objectTypes.find((t) => t.name === objectType)!.primaryKey;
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
    return { name, cardinality, correlation, project, objectType, filter, pk, foreign, perParent, input };
});
type Relationship = NonNullable<Effect.Success<ReturnType<typeof relationship>>>;
function liveRelationship(relationship: Relationship, settings: PlanOptions) {
    const { name, cardinality, correlation, project, objectType, filter, pk, foreign, perParent } =
        relationship;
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
            active.set(batch, {
                keys: [...batch.keys()],
                request: boundedInput(scan, pk, settings, relationship.input),
            });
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
}

export const correlationPlan = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    if (document.select.length !== 1) return;
    const raw = document.select[0]!;
    if (
        raw.kind !== "sub" ||
        raw.value.cardinality !== "many" ||
        (!raw.value.query.select.some((s) => s.kind === "sub") &&
            (settings.readFrom !== "local" || !raw.value.query.where))
    )
        return;
    if (validateQueryDocument(source.ir, document, { sources: source.sources }).length) return;
    const item = resolveQuerySources(source.ir, document, source.sources).select[0]!;
    if (item.kind !== "sub") return;
    const { query, name } = item.value;
    const { select, from } = query;
    const membership = settings.readFrom === "local" ? conditions(query.where) : undefined;
    if (!membership && !select.some((s) => s.kind === "sub")) return;
    const project = projectFields(
        select.filter((item) => item.kind !== "sub"),
        from.binding
    );
    if (!project) return;
    // Apply the root window after membership. Otherwise a removal at the
    // page boundary would hide the next eligible row beyond that window.
    const executor = yield* prepareInputs(source, document, settings);
    const root = yield* exactInput(
        executor,
        membership
            ? {
                  ...query,
                  where: membership.where,
                  page: query.page?.after ? { after: query.page.after } : undefined,
              }
            : query
    );
    if (!root) return;
    const binding = inputBinding(source, from.source.ontology, limits);
    const pk = binding.ir.objectTypes.find((t) => t.name === root.objectType)!.primaryKey;
    const request = boundedInput(root, pk, settings, binding);
    const filters = [];
    for (const { query: child, negative } of membership?.filters ?? []) {
        if (child.page?.limit === 0) return;
        const input = inputBinding(source, child.from.source.ontology, limits);
        const match = join(binding.ir, input.ir, from.binding, root.objectType, child);
        if (!match) return;
        const scan = yield* exactInput(executor, {
            ...child,
            where: match.residual,
            orderBy: undefined,
            page: undefined,
        });
        if (!scan) return;
        const parent = match.parentPath[0] === pk ? undefined : field(...match.parentPath);
        filters.push({
            scan,
            ontology: input.ontology,
            parent,
            foreign: field(...match.path),
            offset: child.page?.offset,
            negative,
        });
    }
    const children = [];
    for (const part of select) {
        if (part.kind !== "sub") continue;
        const link = yield* relationship(
            source,
            binding.ir,
            from.binding,
            root.objectType,
            part,
            executor,
            limits
        );
        if (!link) return;
        children.push(link);
    }
    return { name, root, request, project, filters, children, page: membership ? query.page : undefined, pk };
});

export const correlatedQuery = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
): Effect.fn.Return<IncrementalQuery | undefined, BackendError> {
    const plan = yield* correlationPlan(source, document, settings, limits);
    if (!plan) return;
    const { name, root, request, project, page } = plan;
    const mappings = plan.children.map((link) => liveRelationship(link, settings));
    const tests = plan.filters.map(({ parent, foreign, offset, scan, negative, ontology }) => ({
        scan,
        ontology,
        negative,
        state: existenceChanges(parent, foreign, offset),
    }));
    const matches = (row: SourceRow) => tests.every(({ state, negative }) => state.has(row) !== negative);
    const result = orderedChanges<Entity, Entity>(
        root.query ?? {},
        (row, previous) => {
            const base = project(row.value, previous);
            let next = base;
            for (const link of mappings) {
                const value = link.select(row.key);
                if (previous && value === previous[link.name]) continue;
                if (next === previous) next = Object.assign(Object.create(null), next);
                next[link.name] = value;
            }
            return next;
        },
        page
    );
    let started = false;
    return Effect.fnUntraced(function* (read: Read) {
        const parents = yield* read(request);
        const related = yield* Effect.forEach(tests, ({ scan, ontology }) => read({ scan, ontology }), {
            concurrency: "unbounded",
        });
        for (const link of mappings) link.bind(parents);
        const inputs = yield* Effect.forEach(mappings, (link) => link.read(read), {
            concurrency: "unbounded",
        });
        return (): Roots => {
            const dirty = started ? new Set(parents.before.keys()) : new Set<Key>();
            mappings.forEach((link, i) => link.apply(inputs[i]!, dirty));
            if (!started) {
                started = true;
                tests.forEach(({ state }, i) => state.start(parents, related[i]!));
                const snapshot = parents.snapshot();
                return {
                    [name]: {
                        kind: "rows",
                        ...result.start(tests.length ? snapshot.filter(matches) : snapshot),
                    },
                };
            }
            tests.forEach(({ state }, i) => state.update(parents, related[i]!, dirty));
            const rows = [],
                removed = [];
            for (const key of dirty) {
                const row = parents.current.get(key);
                if (row && matches(row)) rows.push(row);
                else removed.push(key);
            }
            const delta = result.update(rows, removed);
            return delta.rows.length || delta.removed.length ? { [name]: { kind: "rows", ...delta } } : {};
        };
    });
});
