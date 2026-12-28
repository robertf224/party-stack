import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { and, eq, gt, lte, ne, or, queryBuilder } from "@party-stack/ontology-spec/query";
import { subscribeToQuery } from "@party-stack/ontology-subscriptions";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import type { ConnectOntology } from "../spec/index.js";
import type { OAuthAuthorityService } from "./oauthAuthority.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { RuntimeService } from "@party-stack/runtime";

const query = queryBuilder<ConnectOntology>();
// Each head is indexed and bounded. The sweep rechecks the conditions and
// drains a bounded batch, which invalidates the query for its next head.
const expiry = {
    attempts: query
        .from({ a: "OAuthAuthorizationAttempt" })
        .orderBy(({ a }) => a.expiresAt)
        .limit(1)
        .select(({ a }) => ({ id: a.id, at: a.expiresAt })),
    refresh: query
        .from({ c: "OAuthConnection" })
        .where(({ c }) =>
            and(
                ne(c.refreshTokenExpiresAt, undefined),
                or(
                    eq(c.operationId, undefined),
                    and(
                        ne(c.operationExpiresAt, undefined),
                        lte(c.operationExpiresAt, c.refreshTokenExpiresAt)
                    )
                )
            )
        )
        .orderBy(({ c }) => c.refreshTokenExpiresAt)
        .limit(1)
        .select(({ c }) => ({ id: c.id, at: c.refreshTokenExpiresAt })),
    // When an exchange can outlive the refresh token, its lease is the later
    // deadline. Keep this head separate so it cannot delay another expiry.
    leases: query
        .from({ c: "OAuthConnection" })
        .where(({ c }) =>
            and(
                ne(c.refreshTokenExpiresAt, undefined),
                ne(c.operationId, undefined),
                ne(c.operationExpiresAt, undefined),
                gt(c.operationExpiresAt, c.refreshTokenExpiresAt)
            )
        )
        .orderBy(({ c }) => c.operationExpiresAt)
        .limit(1)
        .select(({ c }) => ({ id: c.id, at: c.operationExpiresAt })),
    keys: query
        .from({ k: "ApiKeyConnection" })
        .where(({ k }) => and(eq(k.status, "active"), ne(k.expiresAt, undefined)))
        .orderBy(({ k }) => k.expiresAt)
        .limit(1)
        .select(({ k }) => ({ id: k.id, at: k.expiresAt })),
};
const renewable = query
    .from({ c: "OAuthConnection" })
    .where(({ c }) => and(eq(c.status, "active"), ne(c.accessTokenExpiresAt, undefined)))
    .select(({ c }) => ({ id: c.id, application: c.application, expiresAt: c.accessTokenExpiresAt }));

export interface ConnectSchedule {
    /** Register expiry maintenance with the runtime scheduler. Defaults to true. */
    readonly startMaintenance?: boolean;
    /** Opt in to renewing active OAuth connections before their access tokens
     * expire. A short-lived token is renewed halfway through its remaining life. */
    readonly autoRefresh?: { readonly beforeExpiryMs: number };
}
export const maintainConnect = Effect.fn("Connect.schedule")(function* (
    persistence: OwnedBackendService,
    connect: OAuthAuthorityService,
    options: ConnectSchedule & { readonly runtime: RuntimeService; readonly namespace: string }
) {
    const before = options.autoRefresh?.beforeExpiryMs;
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0))
        return yield* new BackendError({
            operation: "connect.schedule",
            kind: "InvalidConfiguration",
            retryable: false,
            message: "The refresh lead time must be a nonnegative integer.",
        });
    const name = (kind: string) => JSON.stringify(["connect", options.namespace, kind]);
    const install = Effect.gen(function* () {
        const expirySchedule =
            options.startMaintenance === false
                ? undefined
                : yield* subscribeToQuery(persistence, {
                      name: name("expiry"),
                      includeExisting: true,
                      query: expiry,
                      rows: (read) =>
                          Effect.map(read, (heads) =>
                              Object.entries(heads)
                                  .flatMap(([type, rows]) => {
                                      const row = rows[0];
                                      return row?.at ? [{ type, id: row.id, at: row.at }] : [];
                                  })
                                  .sort((a, b) => Temporal.Instant.compare(a.at, b.at))
                                  .slice(0, 1)
                          ),
                      key: (row) => JSON.stringify([row.type, row.id]),
                      revision: (row) => String(row.at),
                      // Waking before an exact expiry would acknowledge an
                      // empty sweep and leave the same deadline behind.
                      at: (row) =>
                          Math.max(
                              0,
                              row.at.round({ smallestUnit: "millisecond", roundingMode: "ceil" })
                                  .epochMilliseconds
                          ),
                      // One call already sweeps a full batch. Let the next
                      // wake take the next head, even if it is overdue.
                      batchSize: 1,
                      run: () => connect.collectExpired(),
                  });
        const refresh =
            before === undefined
                ? undefined
                : yield* subscribeToQuery(persistence, {
                      name: name("refresh"),
                      includeExisting: true,
                      query: renewable,
                      key: "id",
                      // The selection above excludes connections without a deadline.
                      revision: (row) => JSON.stringify([row.application, row.expiresAt!.toString()]),
                      at: ({ expiresAt }, enteredAt) => {
                          const expiry = expiresAt!.epochMilliseconds;
                          const remaining = Math.max(0, expiry - enteredAt);
                          return Math.max(0, expiry - Math.min(before, Math.floor(remaining / 2)));
                      },
                      run: (row) =>
                          connect.refresh(row.id, {
                              application: row.application,
                              expiresAt: row.expiresAt!,
                          }),
                      retryable: (error) => error.retryable,
                      batchSize: 4,
                  });
        return { expiry: expirySchedule, refresh };
    });
    return yield* install.pipe(
        Effect.provideService(Runtime, options.runtime),
        Effect.mapError((cause) => classifyBackendFailure("connect.schedule", cause))
    );
});
