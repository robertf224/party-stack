import { Temporal } from "temporal-polyfill";
import { and, gt, gte, literal, lt, lte, not, or, selectedProperty, selectField, sub } from "./ir.js";
import type { Expression, QueryDocument, QuerySelection } from "../ir/generated/types.js";

interface Boundary {
    readonly field: Expression;
    // True when membership changes strictly after the stored timestamp.
    readonly strict: boolean;
}
interface Predicate {
    readonly bind: (clock: Expression) => Expression;
    /** Necessary conditions independent of time, to narrow the next timestamp scan. */
    readonly fixed?: Expression;
}

/** Recognize both orientations of comparisons against a row timestamp.
 * Unsupported uses of now() are left for normal deterministic query validation.
 * Never interpret literal payloads as expressions. */
function temporalFilter(
    e: Expression,
    binding: string,
    boundaries: Map<string, Boundary>,
    depth = 0
): Predicate | undefined {
    // The normal validator rejects an over-deep expression before execution.
    if (depth > 64) return;
    switch (e.kind) {
        case "and":
        case "or": {
            const terms = e.value.expressions.map((part) =>
                temporalFilter(part, binding, boundaries, depth + 1)
            );
            if (!terms.some(Boolean)) return;
            const fixed =
                e.kind === "and"
                    ? terms.flatMap((t, i) => (t ? (t.fixed ?? []) : e.value.expressions[i]!))
                    : [];
            const combine = e.kind === "and" ? and : or;
            return {
                bind: (clock) =>
                    combine(...terms.map((t, i) => (t ? t.bind(clock) : e.value.expressions[i]!))),
                fixed: fixed.length > 1 ? and(...fixed) : fixed[0],
            };
        }
        case "not": {
            const inner = temporalFilter(e.value.expression, binding, boundaries, depth + 1);
            return inner && { bind: (clock) => not(inner.bind(clock)) };
        }
        case "lt":
        case "lte":
        case "gt":
        case "gte": {
            const { left, right } = e.value;
            const reversed = left.kind === "now";
            if (!reversed && right.kind !== "now") return;
            const field = reversed ? right : left;
            const selected = selectedProperty(field);
            if (selected?.binding !== binding) return;
            // time < now and time >= now both change just AFTER the timestamp.
            const strict = reversed
                ? e.kind === "gt" || e.kind === "lte"
                : e.kind === "lt" || e.kind === "gte";
            boundaries.set(JSON.stringify([selected.property, strict]), { field, strict });
            return {
                bind: (clock) => ({
                    kind: e.kind,
                    value: reversed ? { left: clock, right } : { left, right: clock },
                }),
            };
        }
        default:
            return;
    }
}

export interface TemporalQueryPlan {
    /** Only necessary, time-independent filters. Safe to use for deciding
     * which writes can matter, including before a future time boundary. */
    readonly dependencies: QueryDocument;
    /** A one-shot snapshot needs no additional time probes. */
    snapshot(ms: number): QueryDocument;
    /** Inputs whose membership might have changed from time alone. The
     * old head's lower bound and the new head's complement form a range. */
    crossings(previousMs: number, ms: number): QueryDocument;
    /** Observe a fixed snapshot and these private result names together. */
    readonly heads: ReadonlySet<string>;
    at(ms: number): QueryDocument;
    unpack(result: Record<string, unknown>, ms: number): { visible: Record<string, unknown>; next?: number };
}

/** Compile each result and its next possible change into one read. A separate
 * minimum query could see a newer snapshot and skip a crossing. Candidate
 * times ignore paging and grouping because an invisible input can enter a
 * window or change a group. Extra early wakes are safe. */
export function planTemporalQuery(document: QueryDocument): TemporalQueryPlan | undefined {
    if (!document.select.some((item) => item.kind === "sub" && item.value.query.where)) return;
    const names = new Set<string>();
    function reserve(items: readonly QuerySelection[], depth = 0) {
        if (depth > 64) return;
        for (const item of items) {
            if (item.kind !== "selectCase") names.add(item.value.name);
            else {
                for (const branch of item.value.branches) reserve(branch.select, depth + 1);
                reserve(item.value.else ?? [], depth + 1);
            }
        }
    }
    reserve(document.select);
    const heads: {
        name: string;
        strict: boolean;
        bind: (clock: Expression, through?: Expression) => QuerySelection;
    }[] = [];
    const stable = [...document.select];
    const roots = document.select.map((item, index) => {
        if (item.kind !== "sub" || !item.value.query.where) return () => item;
        const query = item.value.query;
        const { from } = query;
        const boundaries = new Map<string, Boundary>();
        const predicate = temporalFilter(item.value.query.where, from.binding, boundaries);
        if (!predicate) return () => item;
        stable[index] = sub(item.value.name, { ...query, where: predicate.fixed }, item.value.cardinality);
        for (const { field, strict } of boundaries.values()) {
            let name = "nextBoundary" + heads.length;
            while (names.has(name)) name += "_";
            names.add(name);
            heads.push({
                name,
                strict,
                bind(clock, through) {
                    const future = (strict ? gte : gt)(field, clock);
                    const range = through ? and(future, (strict ? lt : lte)(field, through)) : future;
                    return sub(name, {
                        from,
                        where: predicate.fixed ? and(predicate.fixed, range) : range,
                        select: [selectField("at", field)],
                        ...(!through && { orderBy: [{ expression: field }], page: { limit: 1 } }),
                    });
                },
            });
        }
        return (clock: Expression) =>
            sub(item.value.name, { ...query, where: predicate.bind(clock) }, item.value.cardinality);
    });
    if (!heads.length) return;
    return {
        dependencies: { ...document, select: stable },
        heads: new Set(heads.map((h) => h.name)),
        snapshot(ms) {
            const clock = literal(Temporal.Instant.fromEpochMilliseconds(ms));
            return { ...document, select: roots.map((root) => root(clock)) };
        },
        crossings(previousMs: number, ms: number): QueryDocument {
            const lower = literal(Temporal.Instant.fromEpochMilliseconds(previousMs));
            const upper = literal(Temporal.Instant.fromEpochMilliseconds(ms));
            return { ...document, select: heads.map((head) => head.bind(lower, upper)) };
        },
        at(ms: number): QueryDocument {
            const clock = literal(Temporal.Instant.fromEpochMilliseconds(ms));
            return {
                ...document,
                select: [...roots.map((root) => root(clock)), ...heads.map((head) => head.bind(clock))],
            };
        },
        unpack(result: Record<string, unknown>, ms: number) {
            const visible = { ...result };
            let next: number | undefined;
            for (const { name, strict } of heads) {
                const rows = visible[name];
                delete visible[name];
                if (!Array.isArray(rows) || rows.length > 1)
                    throw new Error("Invalid timestamp boundary result.");
                if (!rows.length) continue;
                const instant = Temporal.Instant.from(rows[0].at);
                const at = strict
                    ? instant.epochMilliseconds + 1
                    : instant.round({ smallestUnit: "millisecond", roundingMode: "ceil" }).epochMilliseconds;
                if (at <= ms) throw new Error("A future timestamp was expected.");
                next = Math.min(next ?? Infinity, at);
            }
            return { visible, next };
        },
    };
}
