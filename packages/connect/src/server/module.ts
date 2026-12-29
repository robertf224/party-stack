import {
    implementation,
    immutableDefinition,
    egress as route,
    onEnter,
    onSchedule,
    projected,
    schema as s,
    type EgressReference,
    type Expression,
} from "@party-stack/ontology-spec";
import { deleteObject, subscribe, updateObject } from "@party-stack/ontology-spec/program";
import { and, eq, lte, ne, now, queryBuilder } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { module } from "@party-stack/ontology-storage/module";
import { workflowActivity } from "@party-stack/ontology-subscriptions";
import { connectAction, hostedActions, inventory } from "../core/module.js";
import { connectSchema, type OAuthApplicationRecord, type ServiceInstanceRecord } from "../spec/index.js";
import { connectionProviders, type ConnectionGrant } from "./bindings.js";
import type { ProviderOptions } from "../core/backend.js";
const types = connectSchema.objectTypes;
const ownedFields = { owner: s.string() };
const application = {
    ...types.OAuthApplication.fields,
    refreshBeforeMs: s.optional(s.integer()),
};
const serviceApplication = {
    id: application.id,
    serviceInstance: application.serviceInstance,
    title: application.title,
    flow: application.flow,
    clientId: application.clientId,
    scopes: application.scopes,
    redirectUrl: application.redirectUrl,
    refreshBeforeMs: application.refreshBeforeMs,
};

const common = ["id", "owner", "title", "userId", "status"] as const;
const accounts = {
    OAuthConnection: [...common, "application", "accessTokenExpiresAt", "renewAt"],
    ApiKeyConnection: [...common, "serviceInstance", "expiresAt"],
    ExternalSessionConnection: [...common, "serviceInstance", "expiresAt"],
} as const;
const instances = Object.keys(types.ServiceInstance.fields);
const apps = Object.keys(serviceApplication);
const grant = (objectType: string, fields: readonly string[], where: Expression, name = objectType) =>
    q.sub(name, {
        from: { source: { objectType }, binding: "o" },
        where,
        select: fields.map((name) => q.selectField(name, q.field("o", name))),
    });

type Account = keyof typeof accounts;
type Destinations = Readonly<
    Record<
        string,
        {
            readonly objectType: Account;
            /** ID of a ServiceInstance declared by this module. Its URL and driver are pinned by the host. */
            readonly serviceInstance: string;
            /** Version of the trusted implementation of this grant. */
            readonly version: string;
        } & NonNullable<Parameters<typeof route>[1]>
    >
>;
function accessField<E extends Destinations, T extends Account>(egress: E | undefined, type: T) {
    const entries = Object.entries(egress ?? {}).filter(([, slot]) => slot.objectType === type);
    if (!entries.length) return;
    // The runtime slot filter and the mapped type select the same grants.
    type Access = {
        [K in keyof E & string as T extends E[K]["objectType"] ? K : never]?: EgressReference<K>;
    };
    const fields = Object.fromEntries(entries.map(([name]) => [name, s.optional(s.egressReference(name))]));
    return s.optional(s.struct(fields) as s.Value<Access>);
}

export interface ConnectModuleOptions<E extends Destinations = Destinations> {
    /** Named outbound grants. Each starts unapproved and can be enabled or
     * removed only by a management action on an individual connection. */
    readonly egress?: E;
    /** Applies to the installer and to every new administrative invocation.
     * Includes permission to configure services, credentials and background work. */
    readonly manage: Expression;
    /** Members may connect their own accounts. The default is administrators only. */
    readonly use?: Expression;
    readonly instances?: readonly ServiceInstanceRecord[];
    /** Client secrets are supplied by the credential provider, never the release. */
    readonly applications?: readonly (Omit<
        OAuthApplicationRecord,
        "clientSecret" | "connection" | "serviceAppId"
    > & {
        readonly refreshBeforeMs?: number;
    })[];
}

function definition<const E extends Destinations>({
    manage: allowAdmin,
    use,
    egress,
}: ConnectModuleOptions<E>) {
    const oauth = accessField(egress, "OAuthConnection");
    const keys = accessField(egress, "ApiKeyConnection");
    const sessions = accessField(egress, "ExternalSessionConnection");
    const grants = { OAuthConnection: oauth, ApiKeyConnection: keys, ExternalSessionConnection: sessions };
    for (const slot of Object.values(egress ?? {})) {
        if (!Object.hasOwn(grants, slot.objectType)) throw new TypeError("Unknown account type for egress.");
    }
    const objects = {
        ...types,
        OAuthApplication: s.objectType({ ...types.OAuthApplication.options, properties: application }),
        OAuthConnection: s.objectType({
            ...types.OAuthConnection.options,
            properties: {
                ...types.OAuthConnection.fields,
                ...(oauth && { access: oauth }),
                ...ownedFields,
                renewAt: s.optional(s.timestamp()),
            },
        }),
        ApiKeyConnection: s.objectType({
            ...types.ApiKeyConnection.options,
            properties: {
                ...types.ApiKeyConnection.fields,
                ...(keys && { access: keys }),
                ...ownedFields,
            },
        }),
        ExternalSessionConnection: s.objectType({
            ...types.ExternalSessionConnection.options,
            properties: {
                ...types.ExternalSessionConnection.fields,
                ...(sessions && { access: sessions }),
                ...ownedFields,
            },
        }),
        ConnectTask: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), work: s.subscription() },
        }),
    };

    // A directory in this authority may allow signup. Connect itself
    // never grants an anonymous user access to saved accounts.
    const authenticated = q.ne(q.user(), q.literal(undefined));
    const manage = q.and(authenticated, allowAdmin);
    const member = q.and(authenticated, use ? q.or(allowAdmin, use) : allowAdmin);
    const owner = q.and(member, q.eq(q.field("o", "owner"), q.user()));
    const mine = q.or(manage, owner);
    const activeOwner = q.and(owner, q.eq(q.field("o", "status"), q.literal("active")));
    const selected = {
        connectionId: s.objectReference("OAuthConnection"),
        application: s.objectReference("OAuthApplication"),
        expiresAt: s.optional(s.timestamp()),
    };
    const caller = [{ parameter: "principalId", expression: q.user() }];
    return s.ontology({
        id: "party-stack.connect",
        user: s.optional(s.string()),
        objectTypes: objects,
        actionTypes: ({ createObject, objectReference }) => ({
            ...connectSchema.actionTypes,
            ...(oauth && {
                setOAuthAccess: s.actionType({
                    parameters: { connection: objectReference("OAuthConnection"), access: oauth },
                    program: ({ connection, access }) => [updateObject(connection, { access })],
                }),
            }),
            ...(keys && {
                setApiKeyAccess: s.actionType({
                    parameters: { connection: objectReference("ApiKeyConnection"), access: keys },
                    program: ({ connection, access }) => [updateObject(connection, { access })],
                }),
            }),
            ...(sessions && {
                setExternalSessionAccess: s.actionType({
                    parameters: {
                        connection: objectReference("ExternalSessionConnection"),
                        access: sessions,
                    },
                    program: ({ connection, access }) => [updateObject(connection, { access })],
                }),
            }),
            registerServiceInstance: s.actionType({
                parameters: types.ServiceInstance.fields,
                program: (args) => [createObject("ServiceInstance", args)],
            }),
            registerOAuthApplication: s.actionType({
                parameters: serviceApplication,
                program: (args) => [createObject("OAuthApplication", args)],
            }),
            createConnectTask: s.actionType({
                parameters: { id: s.string(), rule: s.subscriptionDefinition() },
                program: ({ id, rule }) => [createObject("ConnectTask", { id, work: subscribe(rule) })],
            }),
            updateConnectTask: s.actionType({
                parameters: { task: objectReference("ConnectTask"), rule: s.subscriptionDefinition() },
                program: ({ task, rule }) => [updateObject(task, { work: subscribe(rule) })],
            }),
            removeConnectTask: s.actionType({
                parameters: { task: objectReference("ConnectTask") },
                program: ({ task }) => [deleteObject(task)],
            }),
            expireCredentials: s.actionType({ parameters: {} }),
            renewCredential: s.actionType({ parameters: selected }),
            renewConnection: s.actionType({ parameters: selected, returnType: s.workflowRun() }),
        }),
        policy: {
            objects: {
                select: [
                    grant("ServiceInstance", instances, member),
                    grant(
                        "OAuthApplication",
                        apps,
                        q.or(
                            manage,
                            q.and(member, q.eq(q.field("o", "flow"), q.literal("authorization-code")))
                        )
                    ),
                    // Owners get the same public account shape plus the approved handles.
                    // Every grant must retain required fields such as application.
                    ...(Object.keys(accounts) as Account[]).flatMap((type) => {
                        const fields = accounts[type];
                        const base = grant(type, fields, mine);
                        return grants[type]
                            ? [base, grant(type, [...fields, "access"], activeOwner, type + "Access")]
                            : [base];
                    }),
                    grant("ConnectTask", ["id", "work"], manage),
                ],
            },
            actions: [
                ...[
                    ...(oauth ? ["setOAuthAccess"] : []),
                    ...(keys ? ["setApiKeyAccess"] : []),
                    ...(sessions ? ["setExternalSessionAccess"] : []),
                    "registerServiceInstance",
                    "registerOAuthApplication",
                    "createConnectTask",
                    "updateConnectTask",
                    "removeConnectTask",
                    "connectClientCredentials",
                    "refreshConnection",
                    "renewConnection",
                    "renewCredential",
                    "expireCredentials",
                ].map((actionType) => ({ actionType, check: manage })),
                {
                    actionType: "beginAuthorization",
                    bind: caller,
                    check: q.and(
                        member,
                        q.exists({
                            from: { source: { objectType: "OAuthApplication" }, binding: "a" },
                            where: q.and(
                                q.eq(q.field("a", "id"), q.input("applicationId")),
                                q.eq(q.field("a", "redirectUrl"), q.input("redirectUrl"))
                            ),
                        })
                    ),
                },
                { actionType: "completeAuthorization", bind: caller, check: member },
                ...[
                    "connectApiKey",
                    "attachExternalSession",
                    "disconnectConnection",
                    "forgetConnection",
                    "disconnectApiKey",
                    "forgetApiKey",
                    "disconnectExternalSession",
                    "forgetExternalSession",
                ].map((actionType) => ({ actionType, check: member })),
            ],
        },
    });
}

/** The package exports both the unplaced implementation for composition and
 * a narrow view of it. One deployment can use either or both exports. */
export function connectModule<const E extends Destinations = {}>(options: ConnectModuleOptions<E>) {
    const ontology = definition(options);
    const services =
        options.instances?.map(({ id, title, service, instanceUrl }) => ({
            id,
            title,
            service,
            instanceUrl,
        })) ?? [];
    const targets = new Map(services.map((instance) => [instance.id, instance]));
    if (targets.size !== services.length) throw new TypeError("Service instance IDs must be unique.");
    const grants: Readonly<Record<string, ConnectionGrant>> = immutableDefinition(
        Object.fromEntries(
            Object.entries(options.egress ?? {}).map(([name, grant]) => {
                const instance = targets.get(grant.serviceInstance);
                if (!instance) throw new TypeError("Unknown service instance for egress " + name + ".");
                const binding = route(name, grant);
                return [name, { instance, objectType: grant.objectType, version: grant.version, binding }];
            })
        )
    );
    const bindings = Object.fromEntries(Object.entries(grants).map(([name, { binding }]) => [name, binding]));
    const applications =
        options.applications?.map((row) => {
            if (Object.keys(row).some((key) => !apps.includes(key)))
                throw new TypeError("Only public registration fields belong in a Connect release.");
            if (
                row.refreshBeforeMs !== undefined &&
                (!Number.isSafeInteger(row.refreshBeforeMs) || row.refreshBeforeMs < 0)
            )
                throw new TypeError("Expected a nonnegative refresh lead time in milliseconds.");
            if (row.flow === "authorization-code" && !row.redirectUrl)
                throw new TypeError("An interactive client needs a registered redirect URL.");
            return { ...row };
        }) ?? [];
    const due = queryBuilder<typeof ontology.Type>()
        .from({ c: "OAuthConnection" })
        .where(({ c }) => and(eq(c.status, "active"), ne(c.renewAt, undefined), lte(c.renewAt, now())))
        .select(({ c }) => ({
            connectionId: c.id,
            application: c.application,
            expiresAt: c.accessTokenExpiresAt,
        }));
    const actions = Object.fromEntries(hostedActions.map((name) => [name, connectAction(name, true)]));
    return module({
        build() {
            const connections = implementation({
                ontology,
                indexes: ({ ordered }) => ({
                    renewals: ordered("OAuthConnection", (c) => [c.renewAt]),
                    byOwner: ordered("OAuthConnection", (c) => [c.owner]),
                }),
                actions: {
                    ...actions,
                    renewConnection: {
                        workflow: ({ parameters, applyAction }) => {
                            applyAction("renewCredential", parameters);
                        },
                    },
                },
                objects: {
                    ServiceInstance: services,
                    OAuthApplication: applications,
                    ConnectTask: [
                        {
                            id: "expiry",
                            work: onSchedule({ every: { minutes: 10 } }, { actionType: "expireCredentials" }),
                        },
                        {
                            id: "renew",
                            work: onEnter(due, {
                                actionType: "renewConnection",
                                includeExisting: true,
                                concurrency: 4,
                            }),
                        },
                    ],
                },
            });
            const state = {
                ...connections,
                indexes: [...inventory.indexes!, ...connections.indexes!],
                ...(Object.keys(bindings).length && { bindings }),
            };
            return {
                connections: state,
                // Build the driver's side of exactly these grants on the trusted
                // host. Only the resource graph enters the portable release.
                providers: (options: ProviderOptions) => connectionProviders(options, grants),
                activity: workflowActivity(state),
                accounts: projected(state, {
                    objectTypes: {
                        ...accounts,
                        OAuthApplication: ["id", "title", "serviceInstance"],
                        ServiceInstance: ["id", "title"],
                    },
                }),
            };
        },
    });
}
