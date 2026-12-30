import type { SavedConnection } from "../ServiceConnector.js";

// A refresh marker or other bookkeeping change preserves existing access.
// A new credential, owner, service or status starts a new activation.
export const credentialIdentity = (value: SavedConnection["value"] | undefined) =>
    JSON.stringify(
        !value
            ? null
            : [
                  value.status,
                  value.userId,
                  "application" in value
                      ? [value.application, value.accessToken?.ciphertext]
                      : "sessionId" in value
                        ? [value.serviceInstance, value.sessionId, value.expiresAt]
                        : [value.serviceInstance, value.apiKey?.ciphertext, value.expiresAt],
              ]
    );

/** Approval belongs to a login. Preserve it across token rotation, but
 * never silently promote a fresh login just because its row ID is reused.
 * Device extensions own their own fields. */
export function withoutApproval<T extends object | undefined>(row: T, hosted?: boolean) {
    return row && hosted && Object.hasOwn(row, "access") ? { ...row, access: undefined } : row;
}
