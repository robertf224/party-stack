/** Device caches and pending actions belong to one account. Claims such as roles
 * may change without changing that account. Hosted instances supply their own
 * opaque key when the projected ontology cannot disclose the caller's identity. */
export function replicaOwner(context: Readonly<Record<string, unknown>>): string {
    const user = Object.hasOwn(context, "user") ? context.user : undefined;
    if (user === undefined) return "anonymous";
    // Keep existing string owners addressable. Escape reserved encodings (including
    // legacy compound owners) so that no account can alias a different store.
    if (typeof user === "string" && user.trim())
        return user === "anonymous" || /^(?:account|context|hosted):/.test(user)
            ? "account:" + JSON.stringify(user)
            : user;
    if (typeof user === "number" && Number.isSafeInteger(user)) return "account:" + user;
    throw new TypeError("context.user must contain a nonempty string or integer account identifier.");
}
