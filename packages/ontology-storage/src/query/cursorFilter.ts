import { and, eq, gt, isUndefined, lt, lte, not, or } from "../model.js";
import type { Cursor, Field, Filter, Order } from "../model.js";

/**
 * The filter that matches exactly the rows sorting at or before `cursor` in a query's order:
 * its `orderBy` terms, then the row key ascending. `key` is the field that holds the row key.
 *
 * It states a window's extent as a predicate, so a source that can filter but orders rows by
 * rules of its own can still be asked which rows belong to the window. A missing order value
 * must be `undefined`, as object decoding leaves it; a literal `null` is not matched as missing.
 */
export function throughCursor(orderBy: readonly Order[] | undefined, cursor: Cursor, key: Field): Filter {
    const branches: Filter[] = [];
    // Equal on every earlier term.
    const tied: Filter[] = [];
    (orderBy ?? []).forEach((order, index) => {
        const value = cursor.values[index];
        const descending = order.direction === "desc";
        // Without explicit placement a missing value is the lowest of the value order.
        const missingFirst = (order.nulls ?? (descending ? "last" : "first")) === "first";
        const missing = isUndefined(order.field);
        // Rows this term alone places before the cursor. A range comparison follows the
        // value order: `lt` includes a missing value and `gt` excludes it.
        let before: Filter | undefined;
        if (value === undefined || value === null) before = missingFirst ? undefined : not(missing);
        else if (descending)
            before = missingFirst ? or(gt(order.field, value), missing) : gt(order.field, value);
        else before = missingFirst ? lt(order.field, value) : and(lt(order.field, value), not(missing));
        if (before) branches.push(tied.length ? and(...tied, before) : before);
        tied.push(value === undefined || value === null ? missing : eq(order.field, value));
    });
    const last = lte(key, cursor.key);
    branches.push(tied.length ? and(...tied, last) : last);
    return branches.length === 1 ? branches[0]! : or(...branches);
}
