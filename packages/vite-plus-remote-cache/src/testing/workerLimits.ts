/** The test Worker's limits: a blob limit above one R2 part, to exercise multipart uploads. */
export const WORKER_LIMITS = { key: 1024, fetch: 4096, blob: 12 * 1024 * 1024, store: 13 * 1024 * 1024 };
