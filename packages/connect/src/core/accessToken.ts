import { queryData, BackendError, EncryptedValueSchema } from "@party-stack/ontology-backend";
import { TemporalTimestamp } from "@party-stack/ontology-spec/effect";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Clock, Effect, Schema } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

/** Renew an access token this long before it expires. */
export const accessTokenRenewalWindowMs = 60_000;

/** Whether `connectionAccessToken` would refresh this connection before returning a token.
 * An expired refresh token does not invalidate an otherwise usable access token.
 * Renew a minute early so a token is not sent moments before it expires.
 */
export const accessTokenNeedsRefresh = (
    connection: {
        readonly status: string;
        readonly accessToken?: unknown;
        readonly accessTokenExpiresAt?: { readonly epochMilliseconds: number } | undefined;
    },
    now: number
) =>
    !connection.accessToken ||
    connection.status === "inactive" ||
    (connection.accessTokenExpiresAt !== undefined &&
        connection.accessTokenExpiresAt.epochMilliseconds <= now + accessTokenRenewalWindowMs);
const State = Schema.Struct({
    status: Schema.Literals(["active", "needs-auth", "inactive"]),
    accessToken: Schema.optional(EncryptedValueSchema),
    accessTokenExpiresAt: Schema.optional(TemporalTimestamp),
});

/** Egress convenience over ordinary reads, refresh action and property decryption.
 * Pass `refresh: false` when the caller coordinates renewal itself, as the connection
 * manager does; the stored token is then returned as is.
 * The supplied backend may be local or remote and must authorize token-property
 * access. This adds no alternate permission path or credential-returning RPC.
 */
export const connectionAccessToken = Effect.fn("Connect.accessToken")(function* (
    backend: OntologyBackendService,
    connectionId: string,
    options: { readonly refresh?: boolean } = {}
) {
    if (!backend.encrypted)
        return yield* new BackendError({
            operation: "decrypt",
            kind: "NotImplemented",
            retryable: false,
            message: "Connection property decryption is unavailable.",
        });
    const read = Effect.fnUntraced(function* () {
        const result = yield* queryData(backend, {
            select: [
                q.sub("connections", {
                    from: { source: { objectType: "OAuthConnection" }, binding: "connection" },
                    where: q.eq(q.field("connection", "id"), q.literal(connectionId)),
                    select: ["status", "accessToken", "accessTokenExpiresAt"].map((name) =>
                        q.selectField(name, q.field("connection", name))
                    ),
                }),
            ],
        });
        const rows = yield* Schema.decodeUnknownEffect(Schema.Array(State))(result.connections).pipe(
            Effect.mapError(
                () =>
                    new BackendError({
                        operation: "connect.read",
                        kind: "InvalidResponse",
                        retryable: false,
                        message: "Connection state is invalid.",
                    })
            )
        );
        const row = rows[0];
        if (!row)
            return yield* new BackendError({
                operation: "connect.read",
                kind: "NotFound",
                retryable: false,
                message: "Connection is unavailable.",
            });
        return row;
    });
    let current = yield* read();
    if (options.refresh !== false && accessTokenNeedsRefresh(current, yield* Clock.currentTimeMillis)) {
        yield* backend.applyAction({
            id: crypto.randomUUID(),
            name: "refreshConnection",
            parameters: { connectionId },
        });
        current = yield* read();
    }
    if (!current.accessToken)
        return yield* new BackendError({
            operation: "connect.read",
            kind: "Unauthenticated",
            retryable: false,
            message: "Access credentials are unavailable.",
        });
    const result = yield* backend.encrypted.decrypt({
        ...current.accessToken,
        source: { objectType: "OAuthConnection", primaryKey: connectionId, property: "accessToken" },
    });
    return yield* Schema.decodeUnknownEffect(Schema.String)(result.value).pipe(
        Effect.mapError(
            () =>
                new BackendError({
                    operation: "decrypt",
                    kind: "InvalidResponse",
                    retryable: false,
                    message: "Connection returned an invalid access token.",
                })
        )
    );
});
