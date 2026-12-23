import type { Expr, ExprScope } from "./query/typed.js";
import type { attachment } from "./utils/values.js";

export type ByteRange = {
    /** Zero-based offset in bytes. Defaults to zero. */
    readonly offset?: number;
    /** Omit to read through EOF. */
    readonly length?: number;
};

export type AttachmentSlice<T = attachment> = { attachment: T; range: ByteRange };

export const validByteRange = ({ offset = 0, length }: ByteRange) =>
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    (length === undefined || (Number.isSafeInteger(length) && length >= 0));

/** A serializable byte view. In a query this lowers to a normal struct projection.
 * It carries the original handle, so it does not establish a new blob identity. */
export function slice<T extends attachment | Expr<attachment | null | undefined, ExprScope, unknown>>(
    file: T,
    range: ByteRange
): AttachmentSlice<T> {
    if (!validByteRange(range)) throw new RangeError("Invalid byte range.");
    return {
        attachment: file,
        range: { offset: range.offset ?? 0, ...(range.length === undefined ? {} : { length: range.length }) },
    };
}
