import { keyCode, transactionError } from "@party-stack/ontology-storage/driver";
import { Effect, Schema } from "effect";
import type { ObjectUpgrade } from "@party-stack/ontology-storage/module";
import type { Overlay } from "@party-stack/ontology-storage/overlay";
import type { Key, Table, Transaction } from "@party-stack/ontology-storage/tables";

// Persist only proven, unambiguous field moves and validated scalar defaults.
// A restart does not need the old executable module to read mixed rows.
const scalar = Schema.Union([Schema.String, Schema.Boolean, Schema.Finite]);
const key = Schema.Union([Schema.String, Schema.Finite]);
const rule = Schema.Struct({
    through: Schema.NullOr(key),
    inheritedThrough: Schema.NullOr(key),
    objectType: Schema.String,
    moves: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
    defaults: Schema.Array(Schema.Struct({ name: Schema.String, value: scalar })),
});
export type RowRewrite = typeof rule.Type;
export const rewriteCheckpoint = Schema.Struct({
    generation: Schema.String,
    remaining: Schema.NonEmptyArray(rule),
    inherited: Schema.Boolean,
    after: Schema.optional(key),
});
export type RewriteCheckpoint = typeof rewriteCheckpoint.Type;
export type RowReader = { adapt?: (row: unknown) => unknown };

/** Compare encoded keys, never property values. In particular a new optional
 * field with a default cannot distinguish a user clearing it from an old row. */
type Translation = Omit<RowRewrite, "through" | "inheritedThrough">;
export function planRewrite({ source, target, fields }: ObjectUpgrade): Translation | undefined {
    if (
        source.name !== target.name ||
        source.primaryKey !== target.primaryKey ||
        fields.paths.size !== source.properties.length
    )
        return;
    const old = new Set(source.properties.map((p) => p.name));
    const current = new Map(target.properties.map((p) => [p.name, p]));
    const moves = [];
    const defaults = [];
    const carried = new Set<string>();
    for (const p of source.properties) {
        const next = fields.paths.get(p.name);
        if (!next) return;
        const property = current.get(next);
        if (!property || (p.id ?? p.name) !== (property.id ?? next)) return;
        carried.add(next);
        if (next === p.name) continue;
        // Swaps, reusing an old spelling and renamed primary keys require
        // atomic conversion. New rows can otherwise masquerade as old rows.
        if (old.has(next) || current.has(p.name)) return;
        moves.push({ from: p.name, to: next });
    }
    for (const p of target.properties) {
        if (carried.has(p.name)) continue;
        const expression = fields.expressions.get(p.name);
        if (!expression && p.type.kind === "optional") continue;
        if (
            !["string", "integer", "boolean", "double", "float"].includes(p.type.kind) ||
            expression?.kind !== "literal" ||
            !Schema.is(scalar)(expression.value.value)
        )
            return;
        defaults.push({ name: p.name, value: expression.value.value });
    }
    return moves.length || defaults.length ? { objectType: source.name, moves, defaults } : undefined;
}

export function adaptRow(rule: RowRewrite) {
    const names = new Map(rule.moves.map(({ from, to }) => [from, to]));
    return (input: unknown) => {
        if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
        const missing = rule.defaults.filter(({ name }) => !Object.hasOwn(input, name));
        if (!missing.length && !rule.moves.some(({ from }) => Object.hasOwn(input, from))) return input;
        for (const { from, to } of rule.moves)
            if (Object.hasOwn(input, from) && Object.hasOwn(input, to))
                throw new Error("Conflicting field spellings in cached row.");
        // Rename the encoded value so encrypted device copies survive. The
        // target codec still validates the complete object after translation.
        return Object.fromEntries([
            ...Object.entries(input).map(([key, value]) => [names.get(key) ?? key, value]),
            ...missing.map(({ name, value }) => [name, value]),
        ]);
    };
}

const rewritePage = Effect.fnUntraced(function* <A>(
    tx: Transaction,
    table: Table<A>,
    after: Key | undefined,
    through: Key | null
) {
    if (through === null) return;
    // Freeze the same high-water key as the owned backfill. Appends can
    // outpace the worker forever, and already use the new encoding.
    const page = yield* tx.keys(table, { after, limit: 256 });
    const end = keyCode(through);
    const keys = page.filter((k) => keyCode(k) <= end);
    if (keys.length) yield* tx.putMany(table, yield* tx.getMany(table, keys));
    return keys.length === 256 && keys.at(-1) !== through ? keys.at(-1) : undefined;
});

/** Reads and writes use the same snapshot. Concurrent edits already use the
 * target codec, including inserts behind the cursor. Deletes stay deleted. */
export const rewriteRows = Effect.fnUntraced(function* (
    tx: Transaction,
    views: ReadonlyMap<string, Overlay<Record<string, unknown>>>,
    checkpoint: RewriteCheckpoint
) {
    const [rule, ...rest] = checkpoint.remaining;
    const view = views.get(rule.objectType);
    if (!view || (checkpoint.inherited && !view.inherited))
        return yield* transactionError("Backend", "Missing object view during cache rewrite.");
    const after = checkpoint.inherited
        ? yield* rewritePage(tx, view.inherited!, checkpoint.after, rule.inheritedThrough)
        : yield* rewritePage(tx, view.base, checkpoint.after, rule.through);
    if (after !== undefined) return { ...checkpoint, after };
    if (!checkpoint.inherited && rule.inheritedThrough !== null)
        return { generation: checkpoint.generation, remaining: checkpoint.remaining, inherited: true };
    if (!rest.length) return;
    return {
        generation: checkpoint.generation,
        remaining: [rest[0]!, ...rest.slice(1)] as const,
        inherited: false,
    };
});
