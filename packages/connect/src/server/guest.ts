import {
    ActionImplementationError,
    type EgressReference,
    type StateActionContext,
    type StateContext,
    type HttpExchange,
} from "@party-stack/ontology-spec";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Effect, Redacted, Result, Schema } from "effect";
import { atomicActions } from "../core/actions.js";
import { credentialIdentity } from "../core/credential.js";
import { connectError, type ConnectError } from "../core/errors.js";
import { credentialActions, type Cleanup } from "../core/logic.js";
import { state } from "./state.js";
import { serviceTransport } from "./transport.js";
import type { OAuthAuthorityService } from "../core/oauthAuthority.js";
import type { ConnectorConfiguration } from "./contract.js";
import type { Encrypted } from "@party-stack/ontology-spec/values";

// The bundler embeds the public service descriptions. Credentials live on
// the deployed objects and never in this artifact.
declare const __partyConnectConfig: ConnectorConfiguration;

const denied = () => connectError("Forbidden", "Account is unavailable.");
const unavailable = () => connectError("Storage", "Credential is unavailable.");
const expired = () => connectError("NeedsAuthentication", "Connection requires a new login.");

const authorize = Effect.fnUntraced(function* (
    { store, values, now, waitFor }: ReturnType<typeof state>,
    connect: OAuthAuthorityService,
    params: {
        key: string;
        slot: string;
        grant: string;
        mode: "check" | "sign" | "refresh";
        version?: string;
    }
) {
    const { key, slot, grant: approval, mode, version: previous } = params;
    const { grants, endpoints } = __partyConnectConfig;
    if (!Object.hasOwn(grants, slot)) return yield* denied();
    const grant = grants[slot]!;
    const instance = endpoints.find(({ instance }) => instance.id === grant.serviceInstance)?.instance;
    if (!instance) return yield* denied();
    const approved = (row: object) => {
        const access = (row as { access?: Record<string, EgressReference> }).access;
        const ref = access && Object.hasOwn(access, slot) ? access[slot] : undefined;
        return ref?.egress === slot && ref.grant === approval;
    };
    const read = () =>
        store
            .transaction(
                Effect.gen(function* () {
                    const row = yield* store.get(grant.objectType, key);
                    if (!row?.owner || !row.userId || row.status !== "active") return yield* denied();
                    if (!approved(row)) return yield* denied();
                    const target =
                        "application" in row
                            ? (yield* store.get("OAuthApplication", row.application))?.serviceInstance
                            : row.serviceInstance;
                    if (target !== instance.id) return yield* denied();
                    const actual = yield* store.get("ServiceInstance", target);
                    if (actual?.instanceUrl !== instance.instanceUrl || actual.service !== instance.service)
                        return yield* denied();
                    const version = moduleFingerprint([
                        row.owner,
                        credentialIdentity(row),
                        "sessionId" in row ? row.credential?.ciphertext : undefined,
                    ]);
                    const deadline = "application" in row ? row.accessTokenExpiresAt : row.expiresAt;
                    return {
                        row,
                        version,
                        due: deadline !== undefined && deadline.epochMilliseconds <= (yield* now),
                    };
                })
            )
            .pipe(
                // A concurrent exchange can invalidate this read-only decision
                // at either edge of its claim. Never replay an outbound call.
                Effect.retry({ times: 2, while: (e) => e.kind === "Storage" && e.retryable })
            );
    let selected = yield* read();
    if (mode === "check") {
        if (previous !== selected.version || selected.due) return yield* expired();
        return { version: selected.version, authorization: "unchanged" };
    }
    const retry = mode === "refresh" && previous === selected.version;
    if (selected.due || retry) {
        const { row } = selected;
        if (!("application" in row)) return yield* expired();
        const prior = selected.version;
        const exchange = yield* Effect.result(
            connect.refresh(row.id, {
                application: row.application,
                ciphertext: row.accessToken?.ciphertext,
            })
        );
        if (Result.isFailure(exchange)) {
            // Another caller (including scheduled work) may have acquired
            // the lease before us or won a concurrent transaction. Reread
            // its result under this call's grant. Never repeat the exchange.
            const error = exchange.failure;
            if (error.kind !== "Busy" && error.kind !== "Storage") return yield* error;
            const settled = yield* Effect.tryPromise({
                try: () =>
                    waitFor(
                        async (tx) => {
                            const current = await tx.get("OAuthConnection", row.id);
                            return (
                                !current?.operationId ||
                                !approved(current) ||
                                current.status !== "active" ||
                                current.owner !== row.owner ||
                                current.userId !== row.userId
                            );
                        },
                        { timeoutMs: 60_000 }
                    ),
                catch: unavailable,
            });
            if (!settled) return yield* error;
        }
        selected = yield* read();
        if (Result.isFailure(exchange) && prior === selected.version) return yield* exchange.failure;
        if (selected.due || selected.row.owner !== row.owner || selected.row.userId !== row.userId)
            return yield* expired();
    }
    const { row, version } = selected;
    const scheme =
        "application" in row
            ? "Bearer"
            : (("sessionId" in row ? instance.externalSession : instance.apiKey)?.scheme ?? "Bearer");
    const handle = "application" in row ? row.accessToken : "sessionId" in row ? row.credential : row.apiKey;
    if (!handle) return yield* expired();
    const token = yield* values.decrypt(Schema.String, handle).pipe(Effect.mapError(unavailable));
    const useProtocol = instance.webSocketAuthentication === "bearer-subprotocol";
    if (useProtocol && scheme !== "Bearer") return yield* unavailable();
    return {
        authorization: scheme + " " + token,
        version,
        ...(useProtocol ? { protocols: ["Bearer-" + token] } : {}),
    };
});

function failure(name: string, error: ConnectError) {
    const kind = error.kind;
    const safeRenewal = name === "renewCredential" && kind === "Provider" && error.retryable;
    return new ActionImplementationError(
        kind === "Configuration"
            ? "InvalidConfiguration"
            : kind === "NeedsAuthentication"
              ? "Unauthenticated"
              : kind === "InvalidAttempt"
                ? "InvalidRequest"
                : kind === "Busy"
                  ? "Conflict"
                  : kind === "Provider" || kind === "Storage"
                    ? "Unavailable"
                    : kind,
        error.retryable,
        !safeRenewal && (kind === "Provider" || kind === "Storage" || kind === "NeedsAuthentication")
            ? "unknown"
            : "not-committed"
    );
}

async function execute(parameters: Record<string, unknown>, ctx: StateActionContext, cleanup?: unknown) {
    const task = Effect.gen(function* () {
        const { name, invokedBy } = ctx;
        const runtime = state(ctx);
        const { store, values, now } = runtime;
        const logic = yield* credentialActions(
            serviceTransport(__partyConnectConfig, ctx, now),
            undefined,
            now
        );
        if (cleanup !== undefined) {
            const job = cleanup as
                | Extract<Cleanup, { kind: "session" }>
                | { kind: "revoke"; application: string; plaintext: string };
            return yield* logic.cleanup(
                store,
                values,
                job.kind === "revoke" ? { ...job, plaintext: Redacted.make(job.plaintext) } : job
            );
        }
        const openInput = (parameter: string) =>
            values
                .decrypt(Schema.String, parameters[parameter] as Encrypted<string>)
                .pipe(Effect.mapError(denied));
        if (name === "configureOAuthSecret") {
            const clientSecret = yield* values
                .encrypt(Schema.String, yield* openInput("clientSecret"))
                .pipe(Effect.mapError(unavailable));
            return yield* store.transaction(
                Effect.gen(function* () {
                    const app = yield* store.get("OAuthApplication", parameters.applicationId as string);
                    if (!app) return yield* denied();
                    yield* store.put("OAuthApplication", { ...app, clientSecret });
                })
            );
        }
        const parameter =
            name === "connectApiKey" ? "apiKey" : name === "attachExternalSession" ? "sessionId" : undefined;
        const request = {
            name,
            parameters: parameter ? { ...parameters, [parameter]: yield* openInput(parameter) } : parameters,
        };
        if (atomicActions.has(name)) {
            const job = yield* logic.mutate(store, request, values);
            if (job)
                ctx.afterCommit(
                    job.kind === "revoke" ? { ...job, plaintext: Redacted.value(job.plaintext) } : job
                );
            return;
        }
        // Machine grants belong to the service that runs Connect.
        // Interactive grants always belong to the originating principal.
        const shared =
            name === "connectClientCredentials" || (name === "connectApiKey" && parameters.shared === true);
        const ops = yield* logic.open(store, values, shared ? ctx.user : invokedBy);
        return yield* ops.apply(request);
    });
    const result = await Effect.runPromise(Effect.result(task));
    if (Result.isFailure(result)) throw failure(ctx.name, result.failure);
    return result.success;
}
// This entry point is called only by the approved transport. Its scoped
// exchange never enters the action schema, outbox, or receipt log.
export async function outbound(http: HttpExchange, ctx: StateContext) {
    const task = Effect.gen(function* () {
        const runtime = state(ctx);
        const { store, values, now } = runtime;
        const logic = yield* credentialActions(
            serviceTransport(__partyConnectConfig, ctx, now),
            undefined,
            now
        );
        const ops = yield* logic.open(store, values, ctx.user);
        if (!http.source || http.source.property !== "access") return yield* denied();
        const { slot, source, grant } = http;
        if (!grant || typeof source.primaryKey !== "string") return yield* denied();
        if (__partyConnectConfig.grants[slot]?.objectType !== source.objectType) return yield* denied();
        const account = { slot, key: source.primaryKey, grant };
        if (http.kind === "check") {
            yield* authorize(runtime, ops.connect, { ...account, mode: "check", version: http.state });
            return;
        }
        const current = yield* authorize(runtime, ops.connect, { ...account, mode: "sign" });
        if (http.kind === "webSocket") {
            return yield* Effect.tryPromise({
                try: () =>
                    http.upgrade({
                        state: current.version,
                        ...(current.protocols
                            ? { protocols: current.protocols }
                            : { headers: { authorization: current.authorization } }),
                    }),
                catch: unavailable,
            });
        }
        const send = (authorization: string) =>
            Effect.tryPromise({
                try: () => http.forward({ headers: { authorization } }),
                catch: unavailable,
            });
        const response = yield* send(current.authorization);
        if (response.status !== 401) return;
        // Renew on a failed write, but never replay it or a consumed body.
        const fresh = yield* authorize(runtime, ops.connect, {
            ...account,
            mode: "refresh",
            version: current.version,
        });
        if (http.method !== "GET" && http.method !== "HEAD") return yield* expired();
        yield* send(fresh.authorization);
    });
    const result = await Effect.runPromise(Effect.result(task));
    if (Result.isFailure(result)) throw failure("egress", result.failure);
}
export const run = (parameters: Record<string, unknown>, ctx: StateActionContext) => execute(parameters, ctx);
export const cleanup = (data: unknown, ctx: StateActionContext) => execute({}, ctx, data);
