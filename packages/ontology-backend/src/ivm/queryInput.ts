import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, type Key, type Row, type Query } from "@party-stack/ontology-storage";
import { afterCursor } from "@party-stack/ontology-storage/query";
import type { BackendError } from "../index.js";
import type { LiveQueryChange } from "../queryChanges.js";
import type { BoundedInput } from "./inputPlan.js";
import type { Cursor } from "@party-stack/ontology-storage";
import type { Effect } from "effect";

export type Entity = Record<string, unknown>;
export type SourceRow = Row<Entity>;
const empty = Object.freeze(Object.create(null) as Entity);
/** Root predicates may be rebound to a later clock instant. Child
 * requests keep their ordinary physical identity across clock ticks. */
export type Read = (request: BoundedInput, root?: string) => Effect.Effect<QueryInput, BackendError>;
export type Roots = Readonly<Record<string, LiveQueryChange>>;
// Reading may suspend and retry. The synchronous commit runs exactly once,
// after all inputs have settled and the result is ready to publish.
export type IncrementalQuery = (read: Read) => Effect.Effect<() => Roots, BackendError>;

/** One physical input. Preserve the value before the first edit until the
 * whole evaluation commits. A move A → B → C in one delivery only needs
 * removing from A and inserting into C. A retry must see the same changes. */
export class QueryInput {
    readonly current = new Map<Key, SourceRow>();
    readonly before = new Map<Key, SourceRow | undefined>();
    private ordered?: readonly SourceRow[];
    private initialized = false;
    constructor(
        private readonly query?: Query,
        private readonly retain?: readonly string[]
    ) {}

    private project(row: SourceRow): SourceRow {
        if (!this.retain) return row;
        if (!this.retain.length) return { key: row.key, value: empty };
        const value: Entity = Object.create(null);
        for (const column of this.retain) {
            if (Object.hasOwn(row.value, column)) value[column] = row.value[column];
        }
        return { key: row.key, value };
    }

    apply(batch: {
        readonly reset: boolean;
        readonly revision?: number;
        readonly rows: readonly SourceRow[];
        readonly removed: readonly Key[];
    }) {
        let changed = !this.initialized;
        this.initialized = true;
        const remove = (key: Key) => {
            const old = this.current.get(key);
            if (!old) return;
            if (!this.before.has(key)) this.before.set(key, old);
            this.current.delete(key);
            changed = true;
        };
        if (batch.reset && this.current.size) {
            const retained = new Set(batch.rows.map((r) => r.key));
            for (const key of this.current.keys()) if (!retained.has(key)) remove(key);
        }
        for (const key of batch.removed) remove(key);
        for (const source of batch.rows) {
            const row = this.project(source);
            const old = this.current.get(row.key);
            if (old && equalValues(old.value, row.value)) continue;
            if (!this.before.has(row.key)) this.before.set(row.key, old);
            this.current.set(row.key, row);
            changed = true;
        }
        if (batch.reset) this.ordered = this.retain ? undefined : batch.rows;
        else if (changed) this.ordered = undefined;
        return changed;
    }
    /** Only the general executor needs a sorted array. Incremental plans read
     * changed identities directly and preserve their own result ordering. */
    snapshot() {
        return (this.ordered ??= evaluateQuery([...this.current.values()], { orderBy: this.query?.orderBy }));
    }
    covered(evidence: "local" | "complete" | Cursor) {
        const limit = this.query?.limit;
        if (limit === 0 || evidence === "complete") return true;
        if (evidence === "local" || limit === undefined || this.current.size < limit) return false;
        const after = { ...this.query, after: evidence };
        for (const row of this.current.values()) if (afterCursor(row, after)) return false;
        return true;
    }
}
