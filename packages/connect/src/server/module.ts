import {
    implementation,
    router,
    immutableDefinition,
    type EgressLimits,
    egress,
    onSchedule,
    projected,
    schema as s,
    type EgressReference,
    type Expression,
} from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { caseWhen, contains, literal, type Expr } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { module } from "@party-stack/ontology-storage/module";
import { workflowActivity } from "@party-stack/workflows";
import { atomicActions } from "../core/actions.js";
import { connectionActions, inventory } from "../core/module.js";
import { taskType, taskActions, renewal, renewals, renewalTask } from "../core/tasks.js";
import { connectSchema } from "../spec/index.js";
import { endpoint, service, type ConnectorConfiguration } from "./contract.js";
import { guestSource } from "./guestSource.js";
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
    ApiKeyConnection: [...common, "serviceInstance", "expiresAt", "shared"],
    ExternalSessionConnection: [...common, "serviceInstance", "expiresAt"],
} as const;
const instances = Object.keys(types.ServiceInstance.fields);
const apps = Object.keys(serviceApplication);
const grant = (
    objectType: string,
    fields: readonly string[],
    where: Expression | undefined,
    name = objectType
) =>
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
            /** ID of a ServiceInstance declared by this module. Its approved URL is pinned by the release. */
            readonly serviceInstance: string;
        } & EgressLimits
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
    type Slot = keyof Access & string;
    const names = entries.map(([name]) => name) as [Slot, ...Slot[]];
    return {
        property: s.optional(s.struct(fields) as s.Value<Access>),
        allow: s.list(s.oneOf(names)),
        // Only the program can mint grants, always for its own row and declared slots.
        select: (allow: Expr<Slot[], "row">) =>
            Object.fromEntries(
                names.map((egress) => [
                    egress,
                    caseWhen({ when: contains(allow, egress), then: literal({ egress }) }),
                ])
            ),
    };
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
    /** Who can use approved machine connections and explicitly shared API keys. Defaults to administrators.
     * No personal login is made shared by this permission. */
    readonly useShared?: Expression;
}

function definition<const E extends Destinations>({
    manage: allowAdmin,
    serviceUser,
    useShared,
    use,
    egress,
}: ConnectModuleOptions<E> & { readonly serviceUser: string }) {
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
                ...(oauth && { access: oauth.property }),
                ...ownedFields,
                renewAt: renewal,
            },
        }),
        ApiKeyConnection: s.objectType({
            ...types.ApiKeyConnection.options,
            properties: {
                ...types.ApiKeyConnection.fields,
                shared: s.optional(s.boolean()),
                ...(keys && { access: keys.property }),
                ...ownedFields,
            },
        }),
        ExternalSessionConnection: s.objectType({
            ...types.ExternalSessionConnection.options,
            properties: {
                ...types.ExternalSessionConnection.fields,
                // The hosted session ID is a non-reversible lookup key.
                credential: s.optional(s.encrypted(s.string())),
                ...(sessions && { access: sessions.property }),
                ...ownedFields,
            },
        }),
        ConnectTask: taskType,
    };

    // A directory in this authority may allow signup. Connect itself
    // never grants an anonymous user access to saved accounts.
    const authenticated = q.ne(q.user(), q.literal(undefined));
    const service = q.eq(q.user(), q.literal(serviceUser));
    const manage = q.and(authenticated, q.or(service, allowAdmin));
    const member = use ? q.or(manage, q.and(authenticated, use)) : manage;
    const shared = q.and(
        authenticated,
        useShared ?? allowAdmin,
        q.eq(q.field("o", "owner"), q.literal(serviceUser))
    );
    const sharedOAuth = q.and(
        shared,
        q.exists({
            from: { source: { objectType: "OAuthApplication" }, binding: "app" },
            where: q.and(
                q.eq(q.field("app", "id"), q.field("o", "application")),
                q.eq(q.field("app", "flow"), q.literal("client-credentials"))
            ),
        })
    );
    const sharedKey = q.and(shared, q.eq(q.field("o", "shared"), q.literal(true)));
    const readers = {
        OAuthConnection: sharedOAuth,
        ApiKeyConnection: sharedKey,
        ExternalSessionConnection: q.literal(false),
    };
    const owner = q.and(member, q.eq(q.field("o", "owner"), q.user()));
    const mine = q.or(manage, owner);
    const active = q.eq(q.field("o", "status"), q.literal("active"));
    // Keep ciphertext and private attempts out of every regular query,
    // including a service user's own reads. The additional projection is
    // available only during a credential operation while acting as that user.
    const sensitive = new Set([...connectionActions, "configureOAuthSecret", "forwardRequest"]);
    const privateObjects = {
        select: [
            q.selectCase({
                branches: [
                    {
                        condition: service,
                        select: Object.entries(objects)
                            .filter(([type]) => type !== "ConnectTask")
                            .map(([type, value]) =>
                                grant(type, Object.keys(value.fields), undefined, "private" + type)
                            ),
                    },
                ],
            }),
        ],
    };
    const caller = [{ parameter: "principalId", expression: q.user() }];
    return s.ontology({
        id: "party-stack.connect",
        user: s.optional(s.string()),
        objectTypes: objects,
        actionTypes: ({ createObject, objectReference }) => ({
            ...connectSchema.actionTypes,
            // Encrypt before queueing. A receipt, a retry or a durable
            // action submission must never retain a raw credential.
            configureOAuthSecret: s.actionType({
                parameters: {
                    applicationId: objectReference("OAuthApplication"),
                    clientSecret: s.encrypted(s.string()),
                },
            }),
            connectApiKey: s.actionType({
                parameters: {
                    serviceInstanceId: objectReference("ServiceInstance"),
                    apiKey: s.encrypted(s.string()),
                    shared: s.optional(s.boolean()),
                },
                returnType: s.struct({ connectionId: objectReference("ApiKeyConnection") }),
            }),
            attachExternalSession: s.actionType({
                parameters: {
                    serviceInstanceId: objectReference("ServiceInstance"),
                    sessionId: s.encrypted(s.string()),
                },
                returnType: s.struct({ connectionId: objectReference("ExternalSessionConnection") }),
            }),
            ...(Object.keys(egress ?? {}).length
                ? {
                      forwardRequest: s.actionType({ parameters: {} }),
                  }
                : {}),
            ...(oauth && {
                setOAuthAccess: s.actionType({
                    parameters: { connection: objectReference("OAuthConnection"), allow: oauth.allow },
                    program: ({ connection, allow }) => [
                        updateObject(connection, { access: oauth.select(allow) }),
                    ],
                }),
            }),
            ...(keys && {
                setApiKeyAccess: s.actionType({
                    parameters: { connection: objectReference("ApiKeyConnection"), allow: keys.allow },
                    program: ({ connection, allow }) => [
                        updateObject(connection, { access: keys.select(allow) }),
                    ],
                }),
            }),
            ...(sessions && {
                setExternalSessionAccess: s.actionType({
                    parameters: {
                        connection: objectReference("ExternalSessionConnection"),
                        allow: sessions.allow,
                    },
                    program: ({ connection, allow }) => [
                        updateObject(connection, { access: sessions.select(allow) }),
                    ],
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
            ...taskActions(objectReference("ConnectTask")),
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
                        const activeOwner = q.and(active, q.or(owner, readers[type]));
                        const base = grant(type, fields, mine);
                        return grants[type]
                            ? [base, grant(type, [...fields, "access"], activeOwner, type + "Access")]
                            : [base];
                    }),
                    grant("ConnectTask", ["id", "work"], manage),
                ],
            },
            actions: [
                ...(Object.keys(egress ?? {}).length
                    ? [{ actionType: "forwardRequest", check: service }]
                    : []),
                ...[
                    "configureOAuthSecret",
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
                {
                    actionType: "connectApiKey",
                    check: q.or(
                        manage,
                        q.and(member, q.eq(q.coalesce(q.input("shared"), q.literal(false)), q.literal(false)))
                    ),
                },
                { actionType: "attachExternalSession", check: member },
                ...Object.entries({
                    Connection: "OAuthConnection",
                    ApiKey: "ApiKeyConnection",
                    ExternalSession: "ExternalSessionConnection",
                }).flatMap(([suffix, objectType]) =>
                    ["disconnect", "forget"].map((verb) => ({
                        actionType: verb + suffix,
                        check: q.or(
                            manage,
                            q.and(
                                member,
                                q.exists({
                                    from: { source: { objectType }, binding: "c" },
                                    where: q.and(
                                        q.eq(q.field("c", "id"), q.input("connectionId")),
                                        q.eq(q.field("c", "owner"), q.user())
                                    ),
                                })
                            )
                        ),
                    }))
                ),
            ].map((rule) =>
                sensitive.has(rule.actionType) ? { ...rule, additionalObjects: privateObjects } : rule
            ),
        },
    });
}

// Schema fragments are optional for dynamic configurations. A literal declaration
// tells the SDK exactly which account kinds have approval actions. Derive that
// from the same slot union as the input instead of maintaining a second list.
type DestinationsOf<Options> = Options extends { readonly egress: infer Slots extends Destinations }
    ? Slots
    : "egress" extends keyof Options
      ? Destinations
      : {};
type Contract<E extends Destinations> = ReturnType<typeof definition<E>>;
type Slots<K, Action, E> = K extends "forwardRequest"
    ? keyof E
    : Action extends { parameters: { allow: (infer Name)[] } }
      ? Name
      : K;
type ConfiguredActions<E, A, All = Required<A>> = string extends keyof E
    ? A
    : {
          [K in keyof All as [Slots<K, All[K], E>] extends [never] ? never : K]: All[K];
      };
type Configured<E extends Destinations> = Omit<Contract<E>, "Type"> & {
    readonly Type: Omit<Contract<E>["Type"], "actionTypes"> & {
        actionTypes: ConfiguredActions<E, Contract<E>["Type"]["actionTypes"]>;
    };
};

/** Policies and egress slot names define the contract. Installation supplies
 * only public configuration. Provision secrets with configureOAuthSecret. */
export function connectModule<const Options extends ConnectModuleOptions>(definitionOptions: Options) {
    const options = immutableDefinition(definitionOptions);
    return module({
        imports: {
            serviceUser: s.string(),
            instances: s.optional(s.list(service)),
            applications: s.optional(s.list(s.struct(serviceApplication))),
        },
        build({ serviceUser, instances = [], applications = [] }) {
            if (!serviceUser.trim()) throw new TypeError("Connect requires a service user.");
            const ontology = definition({ ...options, serviceUser });
            const endpoints = instances.map(endpoint);
            const services = instances.map(({ id, title, service, instanceUrl }) => ({
                id,
                title,
                service,
                instanceUrl,
            }));
            const targets = new Map(endpoints.map(({ instance }) => [instance.id, instance]));
            if (targets.size !== services.length) throw new TypeError("Service instance IDs must be unique.");
            const entries = Object.entries(options.egress ?? {});
            const imports = Object.fromEntries(
                endpoints.map(({ slot, instance }) => {
                    return [
                        slot,
                        egress(instance.instanceUrl, {
                            requestHeaders: ["authorization"],
                            methods: ["GET", "POST"],
                        }),
                    ];
                })
            );
            const bindings = Object.fromEntries(
                entries.map(([name, grant]) => {
                    if (Object.hasOwn(imports, name)) throw new TypeError("Duplicate egress slot.");
                    const instance = targets.get(grant.serviceInstance);
                    if (!instance) throw new TypeError("Unknown service instance for egress " + name + ".");
                    if (
                        !(grant.objectType === "OAuthConnection"
                            ? instance.oauth
                            : grant.objectType === "ApiKeyConnection"
                              ? instance.apiKey
                              : instance.externalSession)
                    )
                        throw new TypeError("Missing protocol for egress " + name + ".");
                    return [
                        name,
                        egress(instance.instanceUrl, {
                            methods: grant.methods,
                            pathPrefix: grant.pathPrefix,
                            webSocket: grant.webSocket,
                            requestHeaders: ["authorization"],
                            handler: {
                                actionType: "forwardRequest",
                                source: { objectType: grant.objectType, property: "access" },
                            },
                        }),
                    ];
                })
            );
            const config: ConnectorConfiguration = {
                endpoints,
                grants: Object.fromEntries(
                    entries.map(([slot, { serviceInstance, objectType }]) => [
                        slot,
                        { serviceInstance, objectType },
                    ])
                ),
            };
            const javascript =
                "const __partyConnectConfig=JSON.parse(" +
                JSON.stringify(JSON.stringify(config)) +
                ");\n" +
                guestSource;
            for (const row of applications) {
                if (
                    row.refreshBeforeMs !== undefined &&
                    (!Number.isSafeInteger(row.refreshBeforeMs) || row.refreshBeforeMs < 0)
                )
                    throw new TypeError("Expected a nonnegative refresh lead time in milliseconds.");
                if (row.flow === "authorization-code" && !row.redirectUrl)
                    throw new TypeError("An interactive client needs a registered redirect URL.");
            }
            const actions = Object.fromEntries(
                [
                    ...connectionActions,
                    "configureOAuthSecret",
                    ...(entries.length ? ["forwardRequest"] : []),
                ].map((name) => [
                    name,
                    {
                        mode:
                            atomicActions.has(name) || name === "configureOAuthSecret" ? "atomic" : "effect",
                        runAs: serviceUser,
                        javascript,
                        export: "run",
                        ...(atomicActions.has(name) && { afterCommit: "cleanup" }),
                        ...(endpoints.length &&
                            ![
                                "expireCredentials",
                                "configureOAuthSecret",
                                "disconnectApiKey",
                                "forgetApiKey",
                                "beginAuthorization",
                            ].includes(name) && { imports }),
                    },
                ])
            );
            const connections = implementation(ontology, {
                indexes: ({ ordered }) => ({
                    byOwner: ordered("OAuthConnection", (c) => [c.owner]),
                }),
                actionTypes: { ...actions, ...renewals.actionTypes },
                objects: {
                    ServiceInstance: services,
                    OAuthApplication: applications,
                    ConnectTask: [
                        {
                            id: "expiry",
                            work: onSchedule({ every: { minutes: 10 } }, { actionType: "expireCredentials" }),
                        },
                        renewalTask,
                    ],
                },
            });
            const state = {
                ...connections,
                ontology: ontology as Configured<DestinationsOf<Options>>,
                indexes: [...inventory.indexes!, ...renewals.indexes!, ...connections.indexes!],
                bindings: { ...imports, ...bindings },
            };
            return {
                connections: state,
                // A stored attempt binds the registered URL and user. No
                // handle to the unprojected credential inventory crosses HTTP.
                callbackRouter: router(ontology, {
                    "/callback": {
                        method: "GET",
                        actionType: "completeAuthorization",
                        parameters: { callbackUrl: "url" },
                        idempotencyKey: "url",
                    },
                }),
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
