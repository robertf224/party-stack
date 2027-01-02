import type { Query } from "../model.js";

/** A table may declare that a decoded field is always the row key. Its final
 * ascending order term then repeats the storage query's implicit key suffix.
 * Keep non-row cursor boundaries intact, including arbitrary seek values. */
export function primaryKeyOrder(query: Query, primaryKey: string): Query {
    if (!Array.isArray(query.orderBy) || !query.orderBy.length) return query;
    const last = query.orderBy.at(-1);
    if (
        last?.field?._tag !== "Field" ||
        !Array.isArray(last.field.path) ||
        last.field.path.length !== 1 ||
        last.field.path[0] !== primaryKey ||
        (last.direction !== undefined && last.direction !== "asc") ||
        (last.nulls !== undefined && last.nulls !== "first" && last.nulls !== "last")
    )
        return query;
    if (
        query.after &&
        (!Array.isArray(query.after.values) ||
            query.after.values.length !== query.orderBy.length ||
            query.after.values.at(-1) !== query.after.key)
    )
        return query;
    return {
        ...query,
        orderBy: query.orderBy.slice(0, -1),
        ...(query.after ? { after: { ...query.after, values: query.after.values.slice(0, -1) } } : {}),
    };
}
