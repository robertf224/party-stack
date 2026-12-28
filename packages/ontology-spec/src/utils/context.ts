/** Stable identity within the host's authentication domain. A person and a
 * service account use the same identifier. No claims or tokens belong here. */
export type UserId = string | number;

export function userId(value: unknown): UserId {
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
    throw new TypeError("Expected a nonempty string or integer ID for context.user.");
}

/** Device caches and pending actions belong to one account. Claims such as roles
 * may change without changing that account. Hosted instances supply their own
 * opaque key when the projected ontology cannot disclose the caller's identity. */
export function replicaOwner(context: Readonly<Record<string, unknown>>): string {
    if (!Object.hasOwn(context, "user") || context.user === undefined) return "anonymous";
    const user = userId(context.user);
    // Keep existing string owners addressable. Escape reserved encodings (including
    // legacy compound owners) so that no account can alias a different store.
    if (typeof user === "string")
        return user === "anonymous" || /^(?:account|context|hosted):/.test(user)
            ? "account:" + JSON.stringify(user)
            : user;
    return "account:" + user;
}
