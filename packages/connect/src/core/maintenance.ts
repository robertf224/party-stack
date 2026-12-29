import { implementation, onEnter, provide, type OntologyIR } from "@party-stack/ontology-spec";
import { and, eq, gt, lte, ne, or, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { buildModule, module, generateMigration } from "@party-stack/ontology-storage/module";
import { connectOntology, type ConnectOntology } from "../spec/index.js";
import { inventory, connectAction, connectionActions } from "./module.js";
import { privateInventory, renewalTask, renewals } from "./tasks.js";
const query = queryBuilder<ConnectOntology>();
// Each head is indexed and bounded. The sweep rechecks the conditions and
// drains a bounded batch, which invalidates the query for its next head.
const expiry = {
    attempts: query
        .from({ a: "OAuthAuthorizationAttempt" })
        .where(({ a }) => lte(a.expiresAt, now()))
        .orderBy(({ a }) => a.expiresAt)
        .limit(1)
        .select(({ a }) => ({ id: a.id })),
    refresh: query
        .from({ c: "OAuthConnection" })
        .where(({ c }) =>
            and(
                ne(c.refreshTokenExpiresAt, undefined),
                lte(c.refreshTokenExpiresAt, now()),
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
        .select(({ c }) => ({ id: c.id })),
    // When an exchange can outlive the refresh token, its lease is the later
    // deadline. Keep this head separate so it cannot delay another expiry.
    leases: query
        .from({ c: "OAuthConnection" })
        .where(({ c }) =>
            and(
                ne(c.refreshTokenExpiresAt, undefined),
                ne(c.operationId, undefined),
                ne(c.operationExpiresAt, undefined),
                gt(c.operationExpiresAt, c.refreshTokenExpiresAt),
                lte(c.operationExpiresAt, now())
            )
        )
        .orderBy(({ c }) => c.operationExpiresAt)
        .limit(1)
        .select(({ c }) => ({ id: c.id })),
    keys: query
        .from({ k: "ApiKeyConnection" })
        .where(({ k }) => and(eq(k.status, "active"), ne(k.expiresAt, undefined), lte(k.expiresAt, now())))
        .orderBy(({ k }) => k.expiresAt)
        .limit(1)
        .select(({ k }) => ({ id: k.id })),
};
export interface ConnectSchedule {
    /** Register expiry maintenance with the runtime scheduler. Defaults to true. */
    readonly startMaintenance?: boolean;
    /** Opt in to renewing active OAuth connections before their access tokens
     * expire. A short-lived token is renewed halfway through its remaining life. */
    readonly autoRefresh?: { readonly beforeExpiryMs: number };
}

// Preserve application extensions without giving them the private task namespace.
function withTasks(original: OntologyIR): OntologyIR {
    if (original === connectOntology) return privateInventory;
    const contributions = privateInventory.actionTypes.filter(
        (a) => !connectOntology.actionTypes.some((b) => a.name === b.name)
    );
    const task = privateInventory.objectTypes.find((t) => t.name === "ConnectTask")!;
    const renewAt = privateInventory.objectTypes
        .find((t) => t.name === "OAuthConnection")!
        .properties.find((p) => p.name === "renewAt")!;
    return {
        ...original,
        objectTypes: [
            ...original.objectTypes.map((t) =>
                t.name === "OAuthConnection" ? { ...t, properties: [...t.properties, renewAt] } : t
            ),
            task,
        ],
        actionTypes: [...original.actionTypes, ...contributions],
    };
}

/** A private installation can read lease deadlines and authorization attempts.
 * Use ordinary entry triggers on each indexed head. No periodic timer or
 * subscription callback needs access to provider code. */
export function deviceRelease(original: OntologyIR, options: ConnectSchedule, handlers: readonly string[]) {
    const before = options.autoRefresh?.beforeExpiryMs;
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0))
        throw new TypeError("The refresh lead time must be a nonnegative integer.");
    const ontology = withTasks(original);
    const actions = Object.fromEntries(
        [...connectionActions, ...handlers].map((name) => [name, connectAction(name)])
    );
    const deadlines =
        options.startMaintenance === false
            ? []
            : Object.entries(expiry).map(([name, head]) => ({
                  id: "expiry." + name,
                  work: onEnter(head, { actionType: "expireCredentials", includeExisting: true }),
              }));
    const device = module({
        build: () => ({
            connections: implementation({
                ontology,
                indexes: [...inventory.indexes!, ...renewals.indexes!],
                migrations: [generateMigration(original, ontology)],
                actions: { ...actions, ...renewals.actions },
                objects: { ConnectTask: [...deadlines, ...(before === undefined ? [] : [renewalTask])] },
            }),
        }),
    });
    return buildModule(provide(device, {}).connections);
}
