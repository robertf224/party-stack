import { Users } from "@osdk/foundry.admin";
import { toWebEgress, type ConnectionEgress } from "@party-stack/connect";
import { createClient, createOntologyClient, type Client } from "@party-stack/foundry-client";
import {
    BackendError,
    makeOntologyBackend,
    resolveReadLimits,
    objectRead,
    type ActionBinding,
} from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { SubscriptionDefinitionSchema, validateSubscription } from "@party-stack/ontology-spec/effect";
import { candidateKeys } from "@party-stack/ontology-storage";
import { buildModule, verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect, Schema } from "effect";
import { classifyFoundryFailure } from "../adapter/foundryErrors.js";
import { makeFoundryMetadataBackend } from "../meta/backend.js";
import { withRequestSignal } from "../utils/withRequestSignal.js";
import {
    compileMonitor,
    draftFoundryMonitor,
    rid,
    type MonitorDestination,
    type MonitorPlan,
} from "./monitor.js";
import { foundryAutomateOntology as ir } from "./ontology.js";
import { registry } from "./registry.js";
import type { ModuleRelease, SubscriptionDefinition } from "@party-stack/ontology-spec";

export interface FoundryAutomateOptions {
    readonly baseUrl: string;
    readonly egress: ConnectionEgress;
    /** Override the same-origin service root if this enrollment uses a custom path. */
    readonly monitorApi?: string;
    /** Read and create monitors in this folder only. */
    readonly folder: string;
    /** Domain ontology RID. Read only the definitions used by a new monitor. */
    readonly ontology: string;
    /** Optional pinned build for the deployment target. Direct clients discover
     * the action and its object type using the same connection as the write. */
    readonly release?: ModuleRelease;
    /** The host must supply an independently read-back versioned object set.
     * A release cannot supply an arbitrary saved object-set RID. */
    readonly resolveObjectSet?: (
        plan: Extract<MonitorPlan, { kind: "objectsAdded" }>
    ) => Effect.Effect<NonNullable<MonitorDestination["saved"]>, BackendError>;
    readonly maxUnboundedRows?: number;
    readonly maxOverfetchFactor?: number;
}

const invalid = (message: string, kind: BackendError["kind"] = "InvalidRequest") =>
    new BackendError({
        operation: "foundry.automate",
        kind,
        message,
        retryable: false,
        actionOutcome: "not-committed",
    });
const decode = Schema.decodeUnknownSync(
    Schema.Struct({
        title: Schema.String,
        definition: SubscriptionDefinitionSchema,
    }),
    { onExcessProperty: "error" }
);

const currentUser = (client: Client) =>
    Effect.tryPromise({
        try: async (signal) => {
            const actor = await Users.getCurrent(withRequestSignal(client, signal));
            if (typeof actor?.id !== "string" || !actor.id.trim())
                throw invalid("Foundry did not identify the current user.", "InvalidResponse");
            return actor.id;
        },
        catch: (cause) => classifyFoundryFailure("foundry.automate.user", cause),
    });

/** A native, folder-scoped view. Creates are always disabled drafts.
 * Mutable monitor state is read from Foundry, never stored in a local scheduler. */
export const makeFoundryAutomateBackend = Effect.fn("Foundry.automate.open")(function* (
    options: FoundryAutomateOptions
) {
    const { folder: parentRid, ontology: ontologyRid, resolveObjectSet } = options;
    const { api, pinned } = yield* Effect.try({
        try: () => {
            const base = new URL(options.baseUrl);
            const api = new URL(options.monitorApi ?? "/object-sentinel/api", base);
            if (
                base.protocol !== "https:" ||
                base.username ||
                base.password ||
                api.origin !== base.origin ||
                api.username ||
                api.password ||
                api.search ||
                api.hash ||
                !rid(parentRid) ||
                !rid(ontologyRid)
            )
                throw new TypeError();
            if (!api.pathname.endsWith("/")) api.pathname += "/";
            const pinned = options.release === undefined ? undefined : verifyRelease(options.release);
            if (pinned && rid(pinned.manifest.ontology.id) && pinned.manifest.ontology.id !== ontologyRid)
                throw new TypeError();
            return { api, pinned };
        },
        catch: () =>
            invalid(
                "Expected a Foundry folder, ontology, same-origin HTTPS monitor API and compatible optional release.",
                "InvalidConfiguration"
            ),
    });
    const limits = resolveReadLimits(options);
    if (limits instanceof BackendError) return yield* limits;
    const web = yield* toWebEgress(options.egress);
    const client = createClient({ baseUrl: options.baseUrl, fetch: web.fetch });
    const monitors = registry(client, web.fetch, api, parentRid);

    // Reading monitors only requires folder access. Resolve against the live
    // schema on creation so a changed action cannot inherit stale arguments.
    const domain = Effect.fn("Foundry.automate.domain")(function* (definition: SubscriptionDefinition) {
        if (pinned) return pinned;
        const root =
            definition.kind === "onEnter"
                ? objectRead(definition.query)?.subset.from.source.objectType
                : undefined;
        if (definition.kind === "onEnter" && !root)
            return yield* invalid("A Foundry object trigger requires one object type.", "NotImplemented");
        const meta = makeFoundryMetadataBackend({
            client: createOntologyClient({
                baseUrl: options.baseUrl,
                ontologyRid,
                fetch: web.fetch,
                createWebSocket: web.createWebSocket,
            }),
            refetchInterval: false,
        });
        const selected = yield* pull(meta, {
            objectTypeNames: root ? [root] : [],
            actionTypeNames: [definition.actionType],
            functionNames: [],
            includeOmitted: true,
        }).pipe(
            Effect.mapError(
                (e) =>
                    new BackendError({
                        ...e,
                        operation: "foundry.automate.domain",
                        message: "Could not read the requested action's schema.",
                        actionOutcome: "not-committed",
                    })
            )
        );
        if (selected.omitted.length)
            return yield* invalid(
                "The monitor's domain contract cannot be fully represented.",
                "NotImplemented"
            );
        return yield* Effect.try({
            try: () => buildModule({ ontology: { ...selected.ontology, id: ontologyRid } }),
            catch: () => invalid("Invalid monitor domain contract.", "InvalidResponse"),
        });
    });
    const create: ActionBinding = {
        supportsIdempotency: false,
        apply: Effect.fn("Foundry.createAutomation")(function* ({ id, parameters, attachmentUploads }) {
            if (attachmentUploads?.length) return yield* invalid("Automation does not accept attachments.");
            const input = yield* Effect.try({
                try: () => decode(parameters),
                catch: () => invalid("Expected a title and a valid subscription for this ontology."),
            });
            const release = yield* domain(input.definition);
            yield* Effect.try({
                try: () => validateSubscription(release.manifest.ontology, input.definition),
                catch: () => invalid("Expected a title and a valid subscription for this ontology."),
            });
            const plan = yield* compileMonitor(release, ontologyRid, input);
            if (plan.kind === "unsupported")
                return yield* invalid("Unsupported Foundry trigger (" + plan.reason + ").", "NotImplemented");
            if (plan.kind === "objectsAdded" && !resolveObjectSet)
                return yield* invalid("A matching saved object set is required.", "InvalidConfiguration");
            const saved = plan.kind === "objectsAdded" ? yield* resolveObjectSet!(plan) : undefined;
            const userId = yield* currentUser(client);
            const draft = yield* Effect.try({
                try: () => draftFoundryMonitor(plan, { parentRid, userId, saved }),
                catch: () => invalid("Invalid saved set, folder or current user.", "InvalidConfiguration"),
            });
            // Validate the exact payload before the non-idempotent create.
            const validation = yield* Effect.tryPromise({
                try: (signal) => monitors.validate(draft, signal),
                catch: (cause) => {
                    const error = classifyFoundryFailure("foundry.automate.validate-create", cause);
                    return invalid("Could not validate the monitor draft. " + error.message, error.kind);
                },
            });
            if (validation.errors.length || validation.projectScopeIssues.length)
                return yield* invalid("Foundry rejected the monitor configuration or project scope.");
            const locator = yield* Effect.tryPromise({
                try: (signal) => monitors.create(draft, signal),
                catch: (cause) =>
                    cause instanceof BackendError &&
                    cause.operation === "foundry.automate.monitors" &&
                    cause.actionOutcome !== undefined
                        ? cause
                        : new BackendError({
                              operation: "foundry.automate.create",
                              kind: "InvalidResponse",
                              message:
                                  "Could not confirm monitor creation. Inspect the folder before retrying.",
                              retryable: false,
                              actionOutcome: "unknown",
                          }),
            });
            return {
                operationId: id,
                outcome: "committed" as const,
                result: locator.rid,
                affected: [{ objectType: "Automation", keys: [locator.rid] }],
            };
        }),
    };
    return makeOntologyBackend({
        name: "foundry-automate",
        ir,
        sourceId: JSON.stringify(["foundry-automate", api.href, parentRid, ontologyRid]),
        readLimits: limits,
        action: (name) => (name === "createAutomation" ? create : undefined),
        executeFunction: () => Effect.fail(invalid("Automate exposes no functions.", "NotImplemented")),
        refresh: () => ({ pollIntervalMs: 60_000 }),
        supports: (document) => ({
            execute: objectRead(document) ? "exact" : "unsupported",
            watch: "unsupported",
        }),
        scan: (request, _columns, allowance) =>
            Effect.gen(function* () {
                const { objectType, query = {} } = yield* compileObjectSubset(ir, request);
                if (objectType !== "Automation") return yield* invalid("Unknown monitor object.");
                if (query.limit === 0) return { rows: [], complete: true, fetchedRows: 0 };
                const ids = candidateKeys(query.where, "id", Infinity)?.filter(
                    (key): key is string => typeof key === "string" && rid(key)
                );
                const data = yield* Effect.tryPromise({
                    try: (signal) => monitors.read(ids, allowance?.maxRows ?? Infinity, signal),
                    catch: (cause) => classifyFoundryFailure("foundry.automate.read", cause),
                });
                return {
                    ...data,
                    fulfilledSubset: objectSubset(objectType, ids ? { where: query.where } : {}),
                };
            }),
    });
});
