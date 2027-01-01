import { makeConnectManager, acquireConfiguredConnection, toWebEgress } from "@party-stack/connect";
import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { Platform, Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { makeFoundryMetadataBackend } from "../backend.js";
import { makeFoundryServiceConnector } from "../serviceConnector.js";
import { type FoundryDeployment } from "./plan.js";
import { prepareFoundryDeployment } from "./prepare.js";
import { publish } from "./publish.js";
import type { FoundryOAuthConnectionOptions } from "../connectionOptions.js";
import type { OntologyPullConfig, OntologyTarget } from "@party-stack/ontology";
import type { ModuleRelease } from "@party-stack/ontology-spec";
import type { ReleaseGraph } from "@party-stack/ontology-storage/module";

export { draftFoundryObjectPolicy, type FoundryObjectPolicyPlan } from "./objectPolicies.js";
export type { FoundryAutomationPlan } from "./automations.js";
export { draftFoundryMonitor } from "../automate/monitor.js";
export { foundrySources, type FoundryDeployment, type FoundrySource } from "./plan.js";

const DEFAULT_FOUNDRY_SCOPES = [
    "api:use-ontologies-read",
    "offline_access",
    "ontology:view-unredacted-action-type",
    "ontology:view-object-type",
];

export interface FoundryTargetConnection {
    oauth?: FoundryOAuthConnectionOptions;
    token?: string;
    userId?: string;
}

export interface FoundryTargetOptions {
    baseUrl: string;
    ontologyRid: string;
    connection: FoundryTargetConnection;
    /** API names known to return streamed values. Ordinary lists remain lists. */
    streamingFunctions?: readonly string[];
    pull?: Omit<OntologyPullConfig, "backend">;
    /** Omit to expose a read-only target. */
    deploy?: FoundryDeployment;
}

const connect = Effect.fn("Foundry.connect")(function* (options: FoundryTargetOptions) {
    const scopes = options.connection.oauth?.scopes ?? DEFAULT_FOUNDRY_SCOPES;
    const oauth = options.connection.oauth;
    const identity = `foundry:${options.baseUrl}:${oauth?.clientId ?? "api-key"}:${[...scopes].sort().join(",")}`;
    const platform = yield* Platform;
    const runtime = yield* platform
        .acquire({ owner: "connect", namespace: identity })
        .pipe(Effect.mapError((cause) => classifyBackendFailure("foundry.runtime", cause)));
    const manager = yield* makeConnectManager({
        services: [
            {
                connector: makeFoundryServiceConnector({ fetch: oauth?.fetch }),
                instances: [
                    {
                        id: options.baseUrl,
                        title: "Foundry",
                        instanceUrl: options.baseUrl,
                        OAuthApplications: oauth
                            ? [
                                  {
                                      id: oauth.clientId,
                                      title: "Foundry",
                                      clientId: oauth.clientId,
                                      scopes,
                                      redirectUrl: oauth.redirectUrl,
                                      flow: "authorization-code",
                                  },
                              ]
                            : [],
                    },
                ],
            },
        ],
    }).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start.pipe(
        Effect.mapError((cause) => classifyBackendFailure("foundry.runtime", cause))
    );
    const access = yield* acquireConfiguredConnection({
        manager,
        serviceInstanceId: options.baseUrl,
        userId: options.connection.userId,
        apiKey: options.connection.token,
        oauth: oauth ? { applicationId: oauth.clientId, redirectUrl: oauth.redirectUrl } : undefined,
        browserAuthentication: platform.browserAuthentication ?? runtime.browserAuthentication,
    });
    return access.egress;
});

/** Pull and publish with the same connection. Credentials never enter a release. */
export function foundryTarget(options: FoundryTargetOptions) {
    const destination = options.deploy;
    const prepare = (release: ModuleRelease | ReleaseGraph) =>
        prepareFoundryDeployment(release, options.ontologyRid, destination);
    const deploy: OntologyTarget["deploy"] =
        destination &&
        ((release) =>
            Effect.gen(function* () {
                const { plan, publication } = yield* prepare(release);
                if (!publication) return yield* Effect.fail(new TypeError(plan.blockers.join(" ")));
                const { fetch } = yield* toWebEgress(yield* connect(options));
                return yield* Effect.tryPromise({
                    try: (signal) => publish(publication, options.baseUrl, fetch, signal),
                    catch: (cause) =>
                        cause instanceof Error ? cause : new Error("Foundry publication failed."),
                });
            }));
    const target = {
        pull: {
            ...options.pull,
            backend: Effect.gen(function* () {
                return yield* makeFoundryMetadataBackend({
                    baseUrl: options.baseUrl,
                    ontologyId: options.ontologyRid,
                    egress: yield* connect(options),
                    ...(options.streamingFunctions && { streamingFunctions: options.streamingFunctions }),
                });
            }),
        },
        ...(deploy && { deploy }),
    } satisfies OntologyTarget;
    return {
        ...target,
        plan: (release: ModuleRelease | ReleaseGraph) =>
            Effect.map(prepare(release), (result) => result.plan),
    };
}
