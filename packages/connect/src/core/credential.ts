import { Context } from "effect";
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

// Keep the identity private. Only a comparison can leave the credential
// reader, even when the surrounding Effect context is provided externally.
export function matchCredential(record: SavedConnection["value"]) {
    const identity = credentialIdentity(record);
    return (current: SavedConnection["value"]) => credentialIdentity(current) === identity;
}

// A connector can select a fresher credential while opening a socket.
export const ObserveSocketCredential = Context.Reference<
    ((matches: ReturnType<typeof matchCredential>) => void) | undefined
>("@party-stack/connect/ObserveSocketCredential", { defaultValue: () => undefined });
