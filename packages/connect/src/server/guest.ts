import {
    moduleFingerprint,
    operationHandler,
    OperationError,
    type OperationContext,
} from "@party-stack/ontology-storage/module";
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
    { store, values, now }: ReturnType<typeof state>,
    connect: OAuthAuthorityService,
    params: Record<string, unknown>
) {
    const { key, slot, mode, version: previous } = params;
    const { grants, endpoints } = __partyConnectConfig;
    if (typeof key !== "string" || typeof slot !== "string" || !Object.hasOwn(grants, slot))
        return yield* denied();
    const grant = grants[slot]!;
    const instance = endpoints.find(({ instance }) => instance.id === grant.serviceInstance)?.instance;
    if (!instance) return yield* denied();
    const read = () =>
        store.transaction(
            Effect.gen(function* () {
                const row = yield* store.get(grant.objectType, key);
                if (!row?.owner || !row.userId || row.status !== "active") return yield* denied();
                const access = (row as { access?: Record<string, { egress: string }> }).access;
                if (!access || !Object.hasOwn(access, slot) || access[slot]?.egress !== slot)
                    return yield* denied();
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
        yield* connect.refresh(row.id, {
            application: row.application,
            ciphertext: row.accessToken?.ciphertext,
        });
        selected = yield* read();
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
    return { authorization: scheme + " " + token, version };
});

function failure(name: string, error: ConnectError) {
    const kind = error.kind;
    const safeRenewal = name === "renewCredential" && kind === "Provider" && error.retryable;
    return new OperationError(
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

async function execute(parameters: Record<string, unknown>, ctx: OperationContext, cleanup?: unknown) {
    const task = Effect.gen(function* () {
        const { name, caller } = ctx;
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
        const ops = yield* logic.open(store, values, name === "connectClientCredentials" ? ctx.user : caller);
        return name === "authorizeEgress"
            ? yield* authorize(runtime, ops.connect, parameters)
            : yield* ops.apply(request);
    });
    const result = await Effect.runPromise(Effect.result(task));
    if (Result.isFailure(result)) throw failure(ctx.name, result.failure);
    return result.success;
}
export const run = operationHandler(execute, (data, ctx) => execute({}, ctx, data));
