const KiB = 1024;
const MiB = 1024 * KiB;

/** Byte limits on requests. A request over a limit fails with 413; nothing is truncated. */
export interface Limits {
    /** Each `key` or `secondary_key`. */
    readonly key: number;
    /** An entry's opaque `value`. */
    readonly value: number;
    /** A store's `metadata` part. */
    readonly metadata: number;
    /** A fetch request body. */
    readonly fetch: number;
    /** A store's `blob` part. */
    readonly blob: number;
    /** A whole store request, multipart framing included. */
    readonly store: number;
    /** Values up to this size live in the index rather than in object storage. */
    readonly inlineValue: number;
    /** Milliseconds a store may take, from the first byte to publication. */
    readonly storeTimeout: number;
}

/**
 * Defaults follow the reference server's measured budgets. 72 MiB stays below the 100 MB
 * request body limit of Cloudflare's Free and Pro plans.
 */
export const defaultLimits: Limits = {
    key: 16 * KiB,
    value: 4 * MiB,
    metadata: 5 * MiB,
    fetch: 40 * KiB,
    blob: 64 * MiB,
    store: 72 * MiB,
    inlineValue: 256 * KiB,
    storeTimeout: 120_000,
};
