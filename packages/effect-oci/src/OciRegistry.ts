import { Context, Deferred, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { Base64 } from "effect/encoding";
import {
    HttpBody,
    HttpClient,
    HttpClientRequest,
    type HttpClientError,
    type HttpClientResponse,
} from "effect/http";
import * as Reasons from "./OciError.js";
import { OciError, type OciErrorReason } from "./OciError.js";
import * as OciMediaType from "./OciMediaType.js";
import { DOCKER_HUB, type OciReference } from "./OciReference.js";
import * as Sha256 from "./Sha256.js";
import type { Descriptor } from "./OciManifest.js";

/** A registry login. */
export interface Credentials {
    readonly username: string;
    readonly password: Redacted.Redacted<string>;
}

export interface Options {
    /**
     * Logins by registry host, such as `ghcr.io` or `docker.io`. Registries without one are used
     * anonymously, which public repositories allow for pulls.
     */
    readonly credentials?: Readonly<Record<string, Credentials>>;
    /** Which registries to speak plain HTTP to. Defaults to loopback hosts such as `localhost:5000`. */
    readonly plainHttp?: (registry: string) => boolean;
}

/** A manifest's bytes, exactly as the registry stores them, and its descriptor. */
export interface Manifest {
    readonly descriptor: Descriptor;
    readonly bytes: Uint8Array;
}

/** A blob to upload. A streamed body is sent once, with `size` as its length. */
export interface BlobUpload<E = never> {
    readonly digest: string;
    readonly size: number;
    readonly body: Uint8Array | Stream.Stream<Uint8Array, E>;
}

/**
 * The OCI distribution API of one or more registries. References name the registry and
 * repository each call goes to; logins come from the layer's options.
 */
export class OciRegistry extends Context.Service<
    OciRegistry,
    {
        /** The descriptor of a manifest, without downloading it, or `None` when there is none. */
        readonly resolve: (
            reference: OciReference,
            options?: { readonly accept?: ReadonlyArray<string> }
        ) => Effect.Effect<Option.Option<Descriptor>, OciError>;
        /** A manifest by tag or digest. Its digest is verified when the reference has one. */
        readonly getManifest: (
            reference: OciReference,
            options?: { readonly accept?: ReadonlyArray<string> }
        ) => Effect.Effect<Manifest, OciError>;
        /** Store a manifest under the reference's tag, or its digest when it has no tag. */
        readonly putManifest: (
            reference: OciReference,
            manifest: { readonly mediaType: string; readonly bytes: Uint8Array }
        ) => Effect.Effect<Descriptor, OciError>;
        /** Whether the reference's repository has a blob. */
        readonly hasBlob: (reference: OciReference, digest: string) => Effect.Effect<boolean, OciError>;
        /** A blob's bytes, checked against its digest and size as they arrive. */
        readonly getBlob: (
            reference: OciReference,
            descriptor: Pick<Descriptor, "digest" | "size">
        ) => Stream.Stream<Uint8Array, OciError>;
        /** Upload a blob to the reference's repository. */
        readonly pushBlob: <E = never>(
            reference: OciReference,
            blob: BlobUpload<E>
        ) => Effect.Effect<void, OciError | E>;
        /**
         * Link a blob from another repository of the same registry, without uploading it. False when
         * the registry declined, in which case upload it instead.
         */
        readonly mountBlob: (
            reference: OciReference,
            digest: string,
            from: OciReference
        ) => Effect.Effect<boolean, OciError>;
    }
>()("@party-stack/effect-oci/OciRegistry") {
    /** The registry client over the `HttpClient` in context. */
    static readonly layer = (options: Options = {}): Layer.Layer<OciRegistry, never, HttpClient.HttpClient> =>
        Layer.effect(OciRegistry, make(options));
}

/** Docker Hub's API lives on another host than its references name. */
const apiHost = (registry: string) => (registry === DOCKER_HUB ? "registry-1.docker.io" : registry);

/** Whether a registry is this machine, where registries usually serve plain HTTP. */
export const isLoopback = (registry: string): boolean => {
    const host = registry.replace(/:\d+$/, "");
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
};

const reasonsByCode: Record<string, new (props: { message: string }) => OciErrorReason> = {
    BLOB_UNKNOWN: Reasons.NotFound,
    BLOB_UPLOAD_UNKNOWN: Reasons.NotFound,
    MANIFEST_UNKNOWN: Reasons.NotFound,
    NAME_UNKNOWN: Reasons.NotFound,
    UNAUTHORIZED: Reasons.Unauthenticated,
    DENIED: Reasons.PermissionDenied,
    DIGEST_INVALID: Reasons.Corruption,
    SIZE_INVALID: Reasons.Corruption,
    BLOB_UPLOAD_INVALID: Reasons.Validation,
    MANIFEST_INVALID: Reasons.Validation,
    MANIFEST_BLOB_UNKNOWN: Reasons.Validation,
    MANIFEST_UNVERIFIED: Reasons.Validation,
    NAME_INVALID: Reasons.Validation,
    TAG_INVALID: Reasons.Validation,
    UNSUPPORTED: Reasons.Unsupported,
    TOOMANYREQUESTS: Reasons.Retryable,
};

const reasonForStatus = (status: number): new (props: { message: string }) => OciErrorReason => {
    if (status === 401) return Reasons.Unauthenticated;
    if (status === 403) return Reasons.PermissionDenied;
    if (status === 404) return Reasons.NotFound;
    if (status === 405 || status === 501) return Reasons.Unsupported;
    if (status === 408 || status === 429 || status >= 500) return Reasons.Retryable;
    if (status >= 400) return Reasons.Validation;
    return Reasons.Unknown;
};

const RegistryErrors = Schema.fromJsonString(
    Schema.Struct({
        errors: Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.optional(Schema.String) })),
    })
);
const decodeRegistryErrors = Schema.decodeUnknownOption(RegistryErrors);

const TokenResponse = Schema.Struct({
    token: Schema.optional(Schema.String),
    access_token: Schema.optional(Schema.String),
});

interface Challenge {
    readonly scheme: string;
    readonly params: Readonly<Record<string, string>>;
}

/** Parse a `WWW-Authenticate` header such as `Bearer realm="…",service="…",scope="…"`. */
export const parseChallenge = (header: string | undefined): Challenge | undefined => {
    if (header === undefined) return undefined;
    const match = /^\s*(\w+)\s*(.*)$/s.exec(header);
    if (match === null) return undefined;
    const params: Record<string, string> = {};
    for (const [, key, quoted, bare] of match[2]!.matchAll(/(\w+)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]*))/g)) {
        params[key!.toLowerCase()] = quoted === undefined ? bare! : quoted.replace(/\\(.)/g, "$1");
    }
    return { scheme: match[1]!.toLowerCase(), params };
};

const pull = (repository: string) => `repository:${repository}:pull`;
const pullPush = (repository: string) => `repository:${repository}:pull,push`;

interface Call {
    readonly operation: string;
    readonly target: string;
    readonly registry: string;
    readonly scopes: ReadonlyArray<string>;
    readonly request: HttpClientRequest.HttpClientRequest;
    /** Whether the request can be sent again after a login challenge. Streamed bodies cannot. */
    readonly replayable: boolean;
}

/** Build the registry client from an `HttpClient`. */
export const make = Effect.fnUntraced(function* (options: Options = {}) {
    const client = yield* HttpClient.HttpClient;
    const credentials = options.credentials ?? {};
    const plainHttp = options.plainHttp ?? isLoopback;
    /** Authorization headers by registry and scope set, reused until the registry rejects one. */
    const authorizations = new Map<string, string>();

    const baseUrl = (registry: string) =>
        `${plainHttp(registry) ? "http" : "https"}://${apiHost(registry)}/v2/`;
    const url = (reference: OciReference, path: string) =>
        `${baseUrl(reference.registry)}${reference.repository}/${path}`;

    const failure = (call: Pick<Call, "operation" | "target">, reason: OciErrorReason) =>
        new OciError({ operation: call.operation, target: call.target, reason });

    const transport =
        (call: Pick<Call, "operation" | "target">) => (error: HttpClientError.HttpClientError) =>
            failure(
                call,
                error.reason._tag === "TransportError"
                    ? new Reasons.Retryable({ message: error.message })
                    : new Reasons.Unknown({ message: error.message })
            );

    /** Turn an unexpected response into an `OciError`, using the registry's error code when it sent one. */
    const unexpected = (
        call: Pick<Call, "operation" | "target">,
        response: HttpClientResponse.HttpClientResponse
    ) =>
        Effect.gen(function* () {
            const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
            const first = Option.getOrUndefined(decodeRegistryErrors(text))?.errors[0];
            const Reason = (first && reasonsByCode[first.code]) ?? reasonForStatus(response.status);
            const detail = first
                ? `${first.code}${first.message ? `: ${first.message}` : ""}`
                : text.slice(0, 200);
            return yield* Effect.fail(
                failure(call, new Reason({ message: `HTTP ${response.status}${detail ? ` ${detail}` : ""}` }))
            );
        });

    const authorize = Effect.fnUntraced(function* (call: Call, challenge: Challenge | undefined) {
        const login = credentials[call.registry];
        const basic =
            login === undefined
                ? undefined
                : `Basic ${Base64.encode(`${login.username}:${Redacted.value(login.password)}`)}`;
        if (challenge?.scheme === "basic") {
            if (basic === undefined)
                return yield* Effect.fail(
                    failure(
                        call,
                        new Reasons.Unauthenticated({ message: `No credentials for ${call.registry}.` })
                    )
                );
            return basic;
        }
        const realm = challenge?.params.realm;
        if (challenge?.scheme !== "bearer" || realm === undefined)
            return yield* Effect.fail(
                failure(
                    call,
                    new Reasons.Unauthenticated({
                        message: `${call.registry} refused the request without a usable login challenge.`,
                    })
                )
            );
        const scopes = new Set(call.scopes);
        if (challenge.params.scope !== undefined)
            for (const scope of challenge.params.scope.split(" ")) scopes.add(scope);
        let request = HttpClientRequest.get(realm, {
            urlParams: [
                ...(challenge.params.service === undefined
                    ? []
                    : [["service", challenge.params.service] as const]),
                ...[...scopes].map((scope) => ["scope", scope] as const),
            ],
        });
        if (basic !== undefined) request = HttpClientRequest.setHeader(request, "authorization", basic);
        const tokenCall = { operation: call.operation, target: call.target };
        const response = yield* client.execute(request).pipe(Effect.mapError(transport(tokenCall)));
        if (response.status !== 200) {
            const reason =
                response.status === 401 || response.status === 403
                    ? new Reasons.Unauthenticated({
                          message: `${call.registry} rejected the ${basic === undefined ? "anonymous" : "given"} login (HTTP ${response.status}).`,
                      })
                    : undefined;
            if (reason !== undefined) return yield* Effect.fail(failure(call, reason));
            return yield* unexpected(tokenCall, response);
        }
        const body = yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(TokenResponse)),
            Effect.mapError(() =>
                failure(
                    call,
                    new Reasons.Unauthenticated({ message: `${call.registry} sent a malformed token.` })
                )
            )
        );
        const token = body.token ?? body.access_token;
        if (token === undefined)
            return yield* Effect.fail(
                failure(call, new Reasons.Unauthenticated({ message: `${call.registry} sent no token.` }))
            );
        return `Bearer ${token}`;
    });

    /** Send a request, logging in when the registry challenges it and the request can be repeated. */
    const send = Effect.fnUntraced(function* (call: Call) {
        const key = `${call.registry} ${[...call.scopes].sort().join(" ")}`;
        const run = (authorization: string | undefined) =>
            client
                .execute(
                    authorization === undefined
                        ? call.request
                        : HttpClientRequest.setHeader(call.request, "authorization", authorization)
                )
                .pipe(Effect.mapError(transport(call)));
        const response = yield* run(authorizations.get(key));
        if (response.status !== 401 || !call.replayable) return response;
        const authorization = yield* authorize(call, parseChallenge(response.headers["www-authenticate"]));
        authorizations.set(key, authorization);
        return yield* run(authorization);
    });

    const contentType = (response: HttpClientResponse.HttpClientResponse) =>
        response.headers["content-type"]?.split(";")[0]?.trim();

    const getManifest = Effect.fn("OciRegistry.getManifest")(function* (
        reference: OciReference,
        options?: { readonly accept?: ReadonlyArray<string> }
    ) {
        const call = {
            operation: "getManifest",
            target: reference.toString(),
            registry: reference.registry,
            scopes: [pull(reference.repository)],
            replayable: true,
            request: HttpClientRequest.get(url(reference, `manifests/${reference.identifier}`), {
                headers: { accept: (options?.accept ?? OciMediaType.manifestTypes).join(", ") },
            }),
        };
        const response = yield* send(call);
        if (response.status !== 200) return yield* unexpected(call, response);
        const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.mapError(transport(call))));
        const digest = Sha256.digestOf(bytes);
        if (reference.digest?.startsWith("sha256:") && reference.digest !== digest)
            return yield* Effect.fail(
                failure(call, new Reasons.Corruption({ message: `The manifest's digest is ${digest}.` }))
            );
        let mediaType = contentType(response);
        if (mediaType === undefined || !OciMediaType.manifestTypes.includes(mediaType)) {
            // Some registries answer with a generic type; the manifest names its own.
            const parsed = yield* Effect.try({
                try: () =>
                    JSON.parse(new TextDecoder().decode(bytes)) as {
                        mediaType?: unknown;
                        manifests?: unknown;
                    },
                catch: () => failure(call, new Reasons.Validation({ message: "The manifest is not JSON." })),
            });
            mediaType =
                typeof parsed.mediaType === "string"
                    ? parsed.mediaType
                    : Array.isArray(parsed.manifests)
                      ? OciMediaType.OciIndex
                      : OciMediaType.OciManifest;
        }
        return { descriptor: { mediaType, digest, size: bytes.length }, bytes } satisfies Manifest;
    });

    const resolve = Effect.fn("OciRegistry.resolve")(function* (
        reference: OciReference,
        options?: { readonly accept?: ReadonlyArray<string> }
    ) {
        const call = {
            operation: "resolve",
            target: reference.toString(),
            registry: reference.registry,
            scopes: [pull(reference.repository)],
            replayable: true,
            request: HttpClientRequest.head(url(reference, `manifests/${reference.identifier}`), {
                headers: { accept: (options?.accept ?? OciMediaType.manifestTypes).join(", ") },
            }),
        };
        const response = yield* send(call);
        if (response.status === 404) return Option.none<Descriptor>();
        if (response.status !== 200) return yield* unexpected(call, response);
        const digest = response.headers["docker-content-digest"];
        const mediaType = contentType(response);
        const size = Number(response.headers["content-length"]);
        if (digest !== undefined && mediaType !== undefined && Number.isInteger(size))
            return Option.some<Descriptor>({ mediaType, digest, size });
        return Option.some((yield* getManifest(reference, options)).descriptor);
    });

    const putManifest = Effect.fn("OciRegistry.putManifest")(function* (
        reference: OciReference,
        manifest: { readonly mediaType: string; readonly bytes: Uint8Array }
    ) {
        const digest = Sha256.digestOf(manifest.bytes);
        const call = {
            operation: "putManifest",
            target: reference.toString(),
            registry: reference.registry,
            scopes: [pullPush(reference.repository)],
            replayable: true,
            request: HttpClientRequest.put(url(reference, `manifests/${reference.tag ?? digest}`)).pipe(
                HttpClientRequest.setBody(HttpBody.uint8Array(manifest.bytes, manifest.mediaType))
            ),
        };
        const response = yield* send(call);
        if (response.status !== 201 && response.status !== 200) return yield* unexpected(call, response);
        return { mediaType: manifest.mediaType, digest, size: manifest.bytes.length } satisfies Descriptor;
    });

    const hasBlob = Effect.fn("OciRegistry.hasBlob")(function* (reference: OciReference, digest: string) {
        const call = {
            operation: "hasBlob",
            target: `${reference.name}@${digest}`,
            registry: reference.registry,
            scopes: [pull(reference.repository)],
            replayable: true,
            request: HttpClientRequest.head(url(reference, `blobs/${digest}`)),
        };
        const response = yield* send(call);
        if (response.status === 404) return false;
        // A redirect means the blob is served from elsewhere, so it exists.
        if (response.status === 200 || (response.status >= 300 && response.status < 400)) return true;
        return yield* unexpected(call, response);
    });

    const getBlob = (reference: OciReference, descriptor: Pick<Descriptor, "digest" | "size">) => {
        const call = {
            operation: "getBlob",
            target: `${reference.name}@${descriptor.digest}`,
            registry: reference.registry,
            scopes: [pull(reference.repository)],
            replayable: true,
            request: HttpClientRequest.get(url(reference, `blobs/${descriptor.digest}`)),
        };
        return Stream.unwrap(
            Effect.gen(function* () {
                let response = yield* send(call);
                for (let redirects = 0; response.status >= 300 && response.status < 400; redirects++) {
                    const location = response.headers.location;
                    if (location === undefined || redirects === 5) return yield* unexpected(call, response);
                    // Storage behind a redirect authenticates by its URL, and rejects a second scheme.
                    response = yield* client
                        .execute(HttpClientRequest.get(new URL(location, response.request.url).toString()))
                        .pipe(Effect.mapError(transport(call)));
                }
                if (response.status !== 200) return yield* unexpected(call, response);
                return verified(call, descriptor, response.stream.pipe(Stream.mapError(transport(call))));
            })
        ).pipe(Stream.withSpan("OciRegistry.getBlob"));
    };

    const verified = (
        call: Pick<Call, "operation" | "target">,
        descriptor: Pick<Descriptor, "digest" | "size">,
        stream: Stream.Stream<Uint8Array, OciError>
    ): Stream.Stream<Uint8Array, OciError> =>
        Stream.suspend(() => {
            const hasher = Sha256.make();
            let size = 0;
            const check = Effect.suspend(() => {
                const digest = hasher.digestString();
                if (size !== descriptor.size)
                    return Effect.fail(
                        failure(
                            call,
                            new Reasons.Corruption({
                                message: `Received ${size} bytes, expected ${descriptor.size}.`,
                            })
                        )
                    );
                if (descriptor.digest.startsWith("sha256:") && digest !== descriptor.digest)
                    return Effect.fail(
                        failure(call, new Reasons.Corruption({ message: `The blob's digest is ${digest}.` }))
                    );
                return Effect.void;
            });
            return stream.pipe(
                Stream.tap((chunk) =>
                    Effect.sync(() => {
                        hasher.update(chunk);
                        size += chunk.length;
                    })
                ),
                Stream.concat(Stream.fromEffectDrain(check))
            );
        });

    const startUpload = Effect.fnUntraced(function* (
        call: Omit<Call, "request" | "replayable">,
        reference: OciReference,
        urlParams: ReadonlyArray<readonly [string, string]>
    ) {
        const response = yield* send({
            ...call,
            replayable: true,
            request: HttpClientRequest.post(url(reference, "blobs/uploads/"), { urlParams }),
        });
        return response;
    });

    const pushBlob = <E = never>(
        reference: OciReference,
        blob: BlobUpload<E>
    ): Effect.Effect<void, OciError | E> =>
        Effect.gen(function* () {
            const call = {
                operation: "pushBlob",
                target: `${reference.name}@${blob.digest}`,
                registry: reference.registry,
                scopes: [pullPush(reference.repository)],
            };
            const started = yield* startUpload(call, reference, []);
            if (started.status !== 202) return yield* unexpected(call, started);
            const location = started.headers.location;
            if (location === undefined)
                return yield* Effect.fail(
                    failure(
                        call,
                        new Reasons.Unknown({ message: "The registry started an upload without a location." })
                    )
                );
            const target = new URL(location, started.request.url);
            target.searchParams.set("digest", blob.digest);
            const sourceFailed = yield* Deferred.make<never, E>();
            const body =
                blob.body instanceof Uint8Array
                    ? HttpBody.uint8Array(blob.body, "application/octet-stream")
                    : HttpBody.stream(
                          blob.body.pipe(Stream.tapError((error) => Deferred.fail(sourceFailed, error))),
                          "application/octet-stream",
                          blob.size
                      );
            const response = yield* send({
                ...call,
                replayable: blob.body instanceof Uint8Array,
                request: HttpClientRequest.put(target.toString()).pipe(
                    HttpClientRequest.setHeader("content-length", String(blob.size)),
                    HttpClientRequest.setBody(body)
                ),
            }).pipe(
                // A failing body surfaces as a transport error; report the body's own error instead.
                Effect.catch((error: OciError) =>
                    Effect.flatMap(
                        Deferred.poll(sourceFailed),
                        (source): Effect.Effect<never, OciError | E> =>
                            Option.isSome(source) ? source.value : Effect.fail(error)
                    )
                )
            );
            if (response.status !== 201) return yield* unexpected(call, response);
        }).pipe(Effect.withSpan("OciRegistry.pushBlob"));

    const mountBlob = Effect.fn("OciRegistry.mountBlob")(function* (
        reference: OciReference,
        digest: string,
        from: OciReference
    ) {
        const call = {
            operation: "mountBlob",
            target: `${reference.name}@${digest}`,
            registry: reference.registry,
            scopes: [pullPush(reference.repository), pull(from.repository)],
        };
        if (from.registry !== reference.registry) return false;
        const response = yield* startUpload(call, reference, [
            ["mount", digest],
            ["from", from.repository],
        ]);
        if (response.status === 201) return true;
        if (response.status === 202) {
            // The registry opened an upload instead; close it.
            const location = response.headers.location;
            if (location !== undefined)
                yield* send({
                    ...call,
                    replayable: true,
                    request: HttpClientRequest.delete(new URL(location, response.request.url).toString()),
                }).pipe(Effect.ignore);
            return false;
        }
        return yield* unexpected(call, response);
    });

    return OciRegistry.of({ resolve, getManifest, putManifest, hasBlob, getBlob, pushBlob, mountBlob });
});

/** A login from a username and a plain or redacted password. */
export const credentials = (username: string, password: string | Redacted.Redacted<string>): Credentials => ({
    username,
    password: typeof password === "string" ? Redacted.make(password) : password,
});
