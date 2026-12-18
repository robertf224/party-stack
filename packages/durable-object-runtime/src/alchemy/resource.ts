import { ReadWriteBucket } from "@alchemy.run/cloudflare/R2/ReadWriteBucket";
import { ReadWriteBucketBinding } from "@alchemy.run/cloudflare/R2/ReadWriteBucketBinding";
import { ReadSecret, ReadSecretBinding, Secret, Store } from "@alchemy.run/cloudflare/SecretsStore";
import { DurableObject } from "@alchemy.run/cloudflare/Workers/DurableObject";
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { makeOwnedBackend, type OwnedBackendOptions } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { Runtime } from "@party-stack/runtime";
import { Random } from "alchemy/Random";
import { Stack } from "alchemy/Stack";
import { Effect, Redacted, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { claimDurableObjectOntology } from "../identity.js";
import { makeR2Bytes } from "../r2.js";
import { makeDurableObjectRuntime } from "../runtime.js";
import type { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import type { ReadSecretClient } from "@alchemy.run/cloudflare/SecretsStore";
import type { DurableObjectShape } from "@alchemy.run/cloudflare/Workers/DurableObject";
import type { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import type { OntologyAuthenticate, OntologyInternalAccess } from "@party-stack/ontology-server";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { PlatformServices } from "alchemy/Platform";

export interface AlchemyEncryptionKeys {
    /** Key ID for new writes. Keep previous key IDs configured until their ciphertext is retired. */
    readonly active: string;
    /** Secrets contain 32-byte AES keys as 64 hexadecimal characters. Provision/rotate them externally. */
    readonly secrets: Readonly<Record<string, Secret | Effect.Effect<Secret, never, PlatformServices>>>;
}

export interface OntologyDurableObjectOptions {
    readonly ir: OwnedBackendOptions["ir"];
    readonly context?: OwnedBackendOptions["context"];
    readonly mutators?: OwnedBackendOptions["mutators"];
    readonly functions?: OwnedBackendOptions["functions"];
    /** One bounded pass per hour by default. */
    readonly gc?: OwnedBackendOptions["maintenance"];
    /** Optional SQLite budget used only for capacity estimates. */
    readonly storageLimitBytes?: number;
    /** Overrides the generated key. Mutually exclusive with encryptionKeys. */
    readonly encryptionKeyring?: EncryptionKeyringService;
    /** Required R2 binding for attachment bytes. Rows and metadata stay in SQLite. */
    readonly bucket: Bucket | Effect.Effect<Bucket, never, PlatformServices>;
    /** Defaults to the resource name. Instances remain isolated by their DO IDs. */
    readonly ontologyId?: string;
    readonly authenticate: OntologyAuthenticate;
    /** Permit clients to watch subsets, read changes and open replication sessions. Defaults to false. */
    readonly enableRealtime?: boolean;
    /** Enables endpoint-wide diagnostics/admin commands. Never bypasses the IR policy. */
    readonly dangerouslyAllowInternalAccess?: OntologyInternalAccess;
    /** Supply existing versioned secrets instead of provisioning the default key. Mutually exclusive with encryptionKeyring. */
    readonly encryptionKeys?: AlchemyEncryptionKeys;
}
const PositiveInteger = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const GC = Schema.Struct({
    intervalMs: Schema.optional(PositiveInteger),
    orphanGraceMs: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
    ),
    limit: Schema.optional(PositiveInteger),
});

/** An Alchemy DO resource with native storage, authenticated Effect RPC and a bounded GC alarm. */
export function OntologyDurableObject(
    name: string,
    input: OntologyDurableObjectOptions | Effect.Effect<OntologyDurableObjectOptions, never, PlatformServices>
): Effect.Effect<DurableObject<DurableObjectShape>, never, Worker> {
    return DurableObject<DurableObjectShape>()(
        name,
        Effect.gen(function* () {
            const options = yield* Effect.isEffect(input) ? input : Effect.succeed(input);
            const gc = Schema.decodeUnknownSync(GC)(options.gc ?? {});
            const bucket = yield* ReadWriteBucket(options.bucket);
            if (options.encryptionKeyring && options.encryptionKeys)
                return yield* Effect.die(new Error("Supply encryptionKeys or encryptionKeyring, not both."));
            const configured = options.encryptionKeys;
            if (configured && (!configured.active || !Object.hasOwn(configured.secrets, configured.active)))
                return yield* Effect.die(
                    new Error("The active encryption key must have a configured secret.")
                );
            const defaultSecret = Effect.gen(function* () {
                const store = yield* Store(`${name}Secrets`);
                const random = yield* Random(`${name}EncryptionKey`, { bytes: 32 });
                const stack = yield* Stack;
                const identity = JSON.stringify([stack.name, stack.stage, random.FQN]);
                const digest = yield* Effect.promise(() =>
                    crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity))
                );
                const secretName = `party-stack-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
                // Logical ids are unique across resource types. The key material keeps its id,
                // so existing deployments keep their key; the secret takes its own.
                return yield* Secret(`${name}EncryptionSecret`, {
                    name: secretName,
                    store,
                    value: random.text,
                });
            });
            const clients = new Map<string, ReadSecretClient>();
            if (!options.encryptionKeyring)
                for (const [id, secret] of Object.entries(configured?.secrets ?? { v1: defaultSecret }))
                    clients.set(id, yield* ReadSecret(secret));
            return Effect.gen(function* () {
                const keys = new Map<string, CryptoKey>();
                for (const [id, client] of clients) {
                    const key = yield* client.get().pipe(
                        Effect.flatMap((value) =>
                            Schema.decodeUnknownEffect(
                                Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/iu))
                            )(Redacted.value(value))
                        ),
                        Effect.flatMap((hex) =>
                            Effect.tryPromise(() =>
                                crypto.subtle.importKey(
                                    "raw",
                                    Uint8Array.from(hex.match(/../gu)!, (pair) => Number.parseInt(pair, 16)),
                                    "AES-GCM",
                                    false,
                                    ["encrypt", "decrypt"]
                                )
                            )
                        ),
                        Effect.mapError(() => new Error("Could not initialize ontology encryption key.")),
                        Effect.orDie
                    );
                    keys.set(id, key);
                }
                const active = configured?.active ?? "v1";
                const encryptionKeyring: EncryptionKeyringService = options.encryptionKeyring ?? {
                    active: Effect.succeed({ id: active, key: keys.get(active)! }),
                    get: (id) => Effect.succeed(keys.get(id)),
                };
                const state = yield* DurableObjectState;
                const owner = state.id.toString();
                const ontologyId = options.ontologyId ?? name;
                const bytes = yield* makeR2Bytes({ bucket, installationId: owner, ontologyId });
                const runtime = yield* makeDurableObjectRuntime({
                    storage: state.raw.storage,
                    owner,
                    namespace: ontologyId,
                    storageLimitBytes: options.storageLimitBytes,
                    encryptionKeyring,
                    bytes,
                }).pipe(Effect.orDie);
                yield* claimDurableObjectOntology(runtime.tables, ontologyId).pipe(Effect.orDie);
                const backend = yield* makeOwnedBackend({
                    ir: options.ir,
                    context: options.context,
                    mutators: options.mutators,
                    functions: options.functions,
                    ownerLiveness: exclusiveOwnerLiveness(state.raw.storage),
                    maintenance: { ...gc, intervalMs: gc.intervalMs ?? 60 * 60_000 },
                }).pipe(Effect.provideService(Runtime, runtime), Effect.orDie);
                const server = yield* makeOntologyServer({
                    kind: "owned",
                    backend,
                    ir: options.ir,
                    authenticate: options.authenticate,
                    enableRealtime: options.enableRealtime,
                    dangerouslyAllowInternalAccess: options.dangerouslyAllowInternalAccess,
                }).pipe(Effect.orDie);
                const handleRequest = yield* makeOntologyHttpHandler(server);
                yield* runtime.scheduler.start.pipe(Effect.orDie);
                return {
                    fetch: Effect.gen(function* () {
                        const request = yield* HttpServerRequest.HttpServerRequest;
                        const webRequest = yield* HttpServerRequest.toWeb(request);
                        return HttpServerResponse.fromWeb(
                            yield* Effect.promise(() => handleRequest(webRequest))
                        );
                    }),
                    alarm: () => runtime.alarm.pipe(Effect.orDie),
                };
            });
        }).pipe(Effect.provide(ReadWriteBucketBinding), Effect.provide(ReadSecretBinding))
    );
}
