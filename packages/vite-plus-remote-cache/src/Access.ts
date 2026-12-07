import { Effect, Layer, Redacted, Schema } from "effect";
import { Digest, Mac, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";
import { Forbidden, Unauthenticated, Unavailable } from "./Errors.js";

/** Who may read a project's entries and blobs. */
export type ReadAccess =
    | { readonly kind: "public" }
    | {
          /** Requests must present one of these tokens in {@link TOKEN_HEADER}. List two while rotating. */
          readonly kind: "tokens";
          readonly tokens: ReadonlyArray<Redacted.Redacted<string>>;
      };

/** Who may store entries: GitHub Actions jobs, by OIDC token. */
export interface WriteAccess {
    readonly kind: "github-actions";
    /** The repository's numeric ID, which survives renames and transfers. */
    readonly repositoryId: string;
    /** The repository owner's numeric ID. */
    readonly repositoryOwnerId: string;
    /** Refs whose pushes, schedules and manual runs may store. Defaults to `refs/heads/main`. */
    readonly refs?: ReadonlyArray<string> | undefined;
    /** Also accept pull request runs that target one of `refs`. Off by default. */
    readonly pullRequests?: boolean | undefined;
}

/**
 * The header that carries a read token. Vite+ sends it on every request through
 * `run.cache.remote.headers`. Not `Authorization`: setting that disables Vite+'s GitHub OIDC.
 */
export const TOKEN_HEADER = "x-cache-token";

export const Reads = {
    /** Anyone can read. Only public repositories may store, so private code never becomes public. */
    public: { kind: "public" } as ReadAccess,
    /** Readers present one of `tokens`. Any repository visibility may store. */
    tokens: (...tokens: ReadonlyArray<Redacted.Redacted<string>>): ReadAccess => {
        if (tokens.length === 0) throw new Error("Reads.tokens needs at least one token.");
        return { kind: "tokens", tokens };
    },
};

export const Writes = {
    githubActions: (options: Omit<WriteAccess, "kind">): WriteAccess => ({
        kind: "github-actions",
        ...options,
    }),
};

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_JWKS = `${GITHUB_ISSUER}/.well-known/jwks`;

/** The services verification uses besides the key set: WebCrypto digests and signatures. */
export const cryptoLayer = Layer.mergeAll(
    Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
    Digest.layerWebCrypto
);

/**
 * Everything verification needs: GitHub's signing keys, cached and refreshed as they rotate,
 * and WebCrypto. Build it once per process, so the key set is shared between requests.
 */
export const layer = Layer.mergeAll(
    Jwks.layerRemote({ url: GITHUB_JWKS }).pipe(Layer.provide(FetchHttpClient.layer)),
    cryptoLayer
);

const encoder = new TextEncoder();

/** Checks a request's read credentials against `access`. */
export const authorizeRead = Effect.fnUntraced(function* (
    access: ReadAccess,
    headers: Readonly<Record<string, string | undefined>>
) {
    if (access.kind === "public") return;
    const digest = yield* Digest.Digest;
    // Compare fixed-length digests, so timing reveals neither the length nor the content.
    const presented = yield* digest.digest(Digest.sha256, encoder.encode(headers[TOKEN_HEADER] ?? ""));
    let matched = false;
    // Check every token, so timing doesn't reveal which one matched.
    for (const token of access.tokens) {
        const expected = yield* digest.digest(Digest.sha256, encoder.encode(Redacted.value(token)));
        matched = Mac.timingSafeEqual(presented, expected) || matched;
    }
    if (!matched) return yield* new Unauthenticated({ message: "A valid cache token is required." });
});

const GitHubClaims = Schema.Struct({
    repository_id: Schema.String,
    repository_owner_id: Schema.String,
    repository_visibility: Schema.String,
    ref: Schema.String,
    event_name: Schema.String,
    base_ref: Schema.optional(Schema.String),
});
export type GitHubClaims = typeof GitHubClaims.Type;

/** Events whose workflows run the code of the ref they're on. */
const TRUSTED_EVENTS = new Set(["push", "workflow_dispatch", "schedule"]);

const forbidden = (message: string) => new Forbidden({ message });

/**
 * Verifies a GitHub Actions OIDC token minted for `audience`, the project's endpoint URL,
 * and checks it against the project's write policy.
 */
export const authorizeWrite = Effect.fnUntraced(function* (
    write: WriteAccess,
    read: ReadAccess,
    audience: string,
    authorization: string | undefined
) {
    const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization ?? "")?.[1];
    if (!token || token.length > 16 * 1024)
        return yield* new Unauthenticated({ message: "A GitHub Actions OIDC token is required." });
    const { claims } = yield* Jwt.verifyWithKeySet(GitHubClaims, token, {
        issuer: GITHUB_ISSUER,
        audience,
        algorithms: ["RS256"],
        clockTolerance: "30 seconds",
        requiredClaims: ["exp", "iat"],
    }).pipe(
        // Failing to load keys is an outage, not a bad token.
        Effect.mapError((error) =>
            error._tag === "JoseError" && error.reason._tag === "KeySetUnavailable"
                ? new Unavailable({ message: "Could not load GitHub's signing keys.", cause: error })
                : new Unauthenticated({
                      message: "The OIDC token is invalid, expired or lacks repository claims.",
                  })
        )
    );
    if (claims.repository_id !== write.repositoryId || claims.repository_owner_id !== write.repositoryOwnerId)
        return yield* forbidden("This repository may not store to this project.");
    // A public project must never publish a non-public repository's outputs.
    if (read.kind === "public" && claims.repository_visibility !== "public")
        return yield* forbidden("Only public repositories may store to a public project.");
    const refs = write.refs ?? ["refs/heads/main"];
    const trustedRun = TRUSTED_EVENTS.has(claims.event_name) && refs.includes(claims.ref);
    const pullRequest =
        write.pullRequests === true &&
        claims.event_name === "pull_request" &&
        claims.base_ref !== undefined &&
        refs.includes(`refs/heads/${claims.base_ref}`);
    if (!trustedRun && !pullRequest)
        return yield* forbidden("This ref or event may not store to this project.");
    return claims;
});
