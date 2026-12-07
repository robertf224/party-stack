import { Context, Effect, Layer, Result, Stream } from "effect";
import { Base64 } from "effect/encoding";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Sha256 from "../Sha256.js";

/*
 * An in-memory OCI registry behind an `HttpClient`, for tests. It speaks the distribution API the
 * way hosted registries do: bearer-token logins through a token endpoint, upload sessions, mounts
 * across repositories, digest checks, and optionally blobs served through a storage redirect that
 * rejects a second authorization scheme.
 */

export interface RegistryOptions {
    /** Accounts as username to password. When set, every request needs a token from a login. */
    readonly users?: Readonly<Record<string, string>>;
    /** Serve blobs by redirecting to `storage.<host>`, which refuses requests that carry `authorization`. */
    readonly redirectBlobs?: boolean;
    /** Whether cross-repository mounts succeed. Defaults to true. */
    readonly mounts?: boolean;
}

export interface Options {
    /** Behaviour by registry host. Other hosts are open registries without logins. */
    readonly registries?: Readonly<Record<string, RegistryOptions>>;
}

interface StoredManifest {
    readonly mediaType: string;
    readonly bytes: Uint8Array;
}

interface Repository {
    /** Manifests by tag and by digest. */
    readonly manifests: Map<string, StoredManifest>;
    readonly blobs: Set<string>;
}

interface Registry {
    readonly options: RegistryOptions;
    readonly repositories: Map<string, Repository>;
    readonly blobs: Map<string, Uint8Array>;
    readonly uploads: Map<string, string>;
    readonly tokens: Map<string, ReadonlySet<string>>;
}

/** A request the registry received. */
export interface ReceivedRequest {
    readonly method: string;
    readonly url: string;
    readonly authorization: string | undefined;
    readonly contentLength: string | undefined;
    /** Whether the body arrived as a stream rather than one buffer. */
    readonly streamed: boolean;
}

/** Inspect what the in-memory registries hold and received. */
export class MemoryRegistry extends Context.Service<
    MemoryRegistry,
    {
        readonly requests: ReadonlyArray<ReceivedRequest>;
        /** A stored blob's bytes. */
        readonly blob: (registry: string, digest: string) => Uint8Array | undefined;
        /** Whether a repository links a blob. */
        readonly hasBlob: (registry: string, repository: string, digest: string) => boolean;
        /** A stored manifest by tag or digest. */
        readonly manifest: (
            registry: string,
            repository: string,
            reference: string
        ) => StoredManifest | undefined;
        /** Forget the requests received so far. */
        readonly clearRequests: () => void;
    }
>()("@party-stack/effect-oci/testing/MemoryRegistry") {}

const decoder = new TextDecoder();

const respond = (
    request: HttpClientRequest.HttpClientRequest,
    status: number,
    options: { readonly body?: Uint8Array | string; readonly headers?: Record<string, string> } = {}
) =>
    HttpClientResponse.fromWeb(
        request,
        new Response(
            request.method === "HEAD" || status === 204 || options.body === undefined
                ? null
                : typeof options.body === "string"
                  ? options.body
                  : (options.body as Uint8Array<ArrayBuffer>),
            { status, headers: options.headers }
        )
    );

const errorBody = (code: string, message: string) => JSON.stringify({ errors: [{ code, message }] });

const readBody = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
        const body = request.body;
        switch (body._tag) {
            case "Uint8Array":
                return { bytes: body.body, streamed: false };
            case "Stream": {
                const chunks = yield* Stream.runCollect(body.stream).pipe(
                    Effect.mapError(
                        (cause) =>
                            new HttpClientError.HttpClientError({
                                reason: new HttpClientError.TransportError({ request, cause }),
                            })
                    )
                );
                const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
                let offset = 0;
                for (const chunk of chunks) {
                    bytes.set(chunk, offset);
                    offset += chunk.length;
                }
                return { bytes, streamed: true };
            }
            default:
                return { bytes: new Uint8Array(0), streamed: false };
        }
    });

/** The registry as an `HttpClient`, with `MemoryRegistry` to inspect it. Each build starts empty. */
export const layer = (options: Options = {}): Layer.Layer<HttpClient.HttpClient | MemoryRegistry> =>
    Layer.unwrap(Effect.sync(() => build(options)));

const build = (options: Options): Layer.Layer<HttpClient.HttpClient | MemoryRegistry> => {
    const registries = new Map<string, Registry>();
    const requests: Array<ReceivedRequest> = [];
    let counter = 0;

    const registryFor = (host: string): Registry => {
        let registry = registries.get(host);
        if (registry === undefined) {
            registry = {
                options: options.registries?.[host] ?? {},
                repositories: new Map(),
                blobs: new Map(),
                uploads: new Map(),
                tokens: new Map(),
            };
            registries.set(host, registry);
        }
        return registry;
    };
    const repositoryFor = (registry: Registry, name: string): Repository => {
        let repository = registry.repositories.get(name);
        if (repository === undefined) {
            repository = { manifests: new Map(), blobs: new Set() };
            registry.repositories.set(name, repository);
        }
        return repository;
    };

    const handle = (request: HttpClientRequest.HttpClientRequest, url: URL) =>
        Effect.gen(function* () {
            const { bytes, streamed } = yield* readBody(request);
            const authorization = request.headers.authorization;
            requests.push({
                method: request.method,
                url: url.toString(),
                authorization,
                contentLength: request.headers["content-length"],
                streamed,
            });

            if (url.hostname.startsWith("storage.")) {
                if (authorization !== undefined)
                    return respond(request, 400, { body: "Only one authentication mechanism allowed." });
                const registry = registryFor(url.host.slice("storage.".length));
                const blob = registry.blobs.get(url.pathname.slice("/blobs/".length));
                return blob === undefined ? respond(request, 404) : respond(request, 200, { body: blob });
            }

            const registry = registryFor(url.host);
            const users = registry.options.users;

            if (url.pathname === "/token") {
                const basic = authorization?.startsWith("Basic ")
                    ? decoder.decode(
                          Result.getOrElse(Base64.decode(authorization.slice(6)), () => new Uint8Array())
                      )
                    : undefined;
                const [user, password] =
                    basic === undefined
                        ? []
                        : [basic.slice(0, basic.indexOf(":")), basic.slice(basic.indexOf(":") + 1)];
                if (users !== undefined && (user === undefined || users[user] !== password))
                    return respond(request, 401, { body: errorBody("UNAUTHORIZED", "bad credentials") });
                const token = `token-${++counter}`;
                registry.tokens.set(token, new Set(url.searchParams.getAll("scope")));
                return respond(request, 200, { body: JSON.stringify({ token }) });
            }

            if (url.pathname === "/v2/") return respond(request, 200, { body: "{}" });
            const match = /^\/v2\/(.+?)\/(manifests|blobs\/uploads|blobs)\/(.*)$/.exec(url.pathname);
            if (match === null)
                return respond(request, 404, { body: errorBody("NAME_UNKNOWN", url.pathname) });
            const [, name, kind, rest] = match as unknown as [string, string, string, string];

            const push = request.method !== "GET" && request.method !== "HEAD";
            const needed = [`repository:${name}:${push ? "pull,push" : "pull"}`];
            const from = url.searchParams.get("from");
            if (from !== null) needed.push(`repository:${from}:pull`);
            if (users !== undefined) {
                const granted = authorization?.startsWith("Bearer ")
                    ? registry.tokens.get(authorization.slice(7))
                    : undefined;
                const allowed =
                    granted !== undefined && needed.every((scope) => scopeCovered(granted, scope));
                if (!allowed)
                    return respond(request, 401, {
                        body: errorBody("UNAUTHORIZED", "authentication required"),
                        headers: {
                            "www-authenticate": `Bearer realm="https://${url.host}/token",service="${url.host}",scope="${needed[0]}"`,
                        },
                    });
            }

            const repository = repositoryFor(registry, name);

            if (kind === "manifests") {
                if (request.method === "PUT") {
                    const mediaType = request.headers["content-type"] ?? "application/octet-stream";
                    const digest = Sha256.digestOf(bytes);
                    const parsed = JSON.parse(decoder.decode(bytes)) as {
                        config?: { digest: string };
                        layers?: Array<{ digest: string }>;
                    };
                    for (const blob of [...(parsed.config ? [parsed.config] : []), ...(parsed.layers ?? [])])
                        if (!repository.blobs.has(blob.digest))
                            return respond(request, 400, {
                                body: errorBody("MANIFEST_BLOB_UNKNOWN", blob.digest),
                            });
                    const stored = { mediaType, bytes };
                    repository.manifests.set(rest, stored);
                    repository.manifests.set(digest, stored);
                    return respond(request, 201, {
                        headers: { "docker-content-digest": digest, location: url.pathname },
                    });
                }
                const stored = repository.manifests.get(rest);
                if (stored === undefined)
                    return respond(request, 404, { body: errorBody("MANIFEST_UNKNOWN", rest) });
                return respond(request, 200, {
                    body: stored.bytes,
                    headers: {
                        "content-type": stored.mediaType,
                        "docker-content-digest": Sha256.digestOf(stored.bytes),
                        "content-length": String(stored.bytes.length),
                    },
                });
            }

            if (kind === "blobs/uploads") {
                if (request.method === "POST") {
                    const mount = url.searchParams.get("mount");
                    if (mount !== null && from !== null && registry.options.mounts !== false) {
                        if (registry.repositories.get(from)?.blobs.has(mount)) {
                            repository.blobs.add(mount);
                            return respond(request, 201, {
                                headers: { location: `/v2/${name}/blobs/${mount}` },
                            });
                        }
                    }
                    const id = `upload-${++counter}`;
                    registry.uploads.set(id, name);
                    return respond(request, 202, {
                        headers: { location: `/v2/${name}/blobs/uploads/${id}?_state=opaque` },
                    });
                }
                if (request.method === "DELETE") {
                    registry.uploads.delete(rest);
                    return respond(request, 204);
                }
                if (request.method === "PUT") {
                    if (registry.uploads.get(rest) !== name)
                        return respond(request, 404, { body: errorBody("BLOB_UPLOAD_UNKNOWN", rest) });
                    if (url.searchParams.get("_state") !== "opaque")
                        return respond(request, 400, {
                            body: errorBody("BLOB_UPLOAD_INVALID", "lost state"),
                        });
                    const digest = url.searchParams.get("digest") ?? "";
                    if (Sha256.digestOf(bytes) !== digest)
                        return respond(request, 400, { body: errorBody("DIGEST_INVALID", digest) });
                    registry.uploads.delete(rest);
                    registry.blobs.set(digest, bytes);
                    repository.blobs.add(digest);
                    return respond(request, 201, { headers: { "docker-content-digest": digest } });
                }
                return respond(request, 405, { body: errorBody("UNSUPPORTED", request.method) });
            }

            const blob = repository.blobs.has(rest) ? registry.blobs.get(rest) : undefined;
            if (blob === undefined) return respond(request, 404, { body: errorBody("BLOB_UNKNOWN", rest) });
            if (registry.options.redirectBlobs && request.method === "GET")
                return respond(request, 307, {
                    headers: { location: `https://storage.${url.host}/blobs/${rest}` },
                });
            return respond(request, 200, {
                body: blob,
                headers: { "content-length": String(blob.length), "docker-content-digest": rest },
            });
        });

    const client = HttpClient.make((request, url) => handle(request, url));
    const inspect = MemoryRegistry.of({
        requests,
        blob: (host, digest) => registries.get(host)?.blobs.get(digest),
        hasBlob: (host, name, digest) =>
            registries.get(host)?.repositories.get(name)?.blobs.has(digest) ?? false,
        manifest: (host, name, reference) =>
            registries.get(host)?.repositories.get(name)?.manifests.get(reference),
        clearRequests: () => {
            requests.length = 0;
        },
    });
    return Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.succeed(MemoryRegistry, inspect)
    );
};

/** Whether granted scopes allow `wanted`, such as `repository:app:pull`. */
const scopeCovered = (granted: ReadonlySet<string>, wanted: string): boolean => {
    const [type, name, actions] = wanted.split(":") as [string, string, string];
    return actions.split(",").every((action) =>
        [...granted].some((scope) => {
            const [grantedType, grantedName, grantedActions = ""] = scope.split(":");
            return grantedType === type && grantedName === name && grantedActions.split(",").includes(action);
        })
    );
};
