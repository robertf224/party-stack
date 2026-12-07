import { Layer, Redacted } from "effect";
import { HttpEffect } from "effect/http";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { GITHUB_ISSUER, GITHUB_JWKS, Jwks, Reads, TOKEN_HEADER, Writes, type ReadAccess } from "../Access.js";
import * as Memory from "../Memory.js";
import { handleRequest, RemoteCacheConfig, type Project } from "../Server.js";
import type { ConformanceTarget } from "./conformance.js";

export const ORIGIN = "https://cache.test";
export const READ_TOKEN = "read-token";
export const REPOSITORY = { repositoryId: "1001", repositoryOwnerId: "2002" };

/** Signs GitHub Actions OIDC tokens that a test {@link Jwks} layer trusts. */
export const makeIssuer = async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" };
    const keys = createLocalJWKSet({ keys: [jwk] });
    const layer = Layer.succeed(
        Jwks,
        Jwks.of({
            get: (url) => {
                if (url !== GITHUB_JWKS) throw new Error(`Unexpected JWKS URL: ${url}`);
                return keys;
            },
        })
    );
    const sign = (audience: string, claims: Record<string, unknown> = {}) => {
        const now = Math.floor(Date.now() / 1000);
        return new SignJWT({
            repository_id: REPOSITORY.repositoryId,
            repository_owner_id: REPOSITORY.repositoryOwnerId,
            repository_visibility: "private",
            ref: "refs/heads/main",
            ref_type: "branch",
            event_name: "push",
            ...claims,
        })
            .setProtectedHeader({ alg: "RS256", kid: "test" })
            .setIssuer(GITHUB_ISSUER)
            .setAudience(audience)
            .setIssuedAt(now)
            .setExpirationTime(typeof claims.exp === "number" ? claims.exp : now + 300)
            .sign(privateKey);
    };
    return { layer, sign };
};

export const project = (name: string, read: ReadAccess, overrides: Partial<Project> = {}): Project => ({
    name,
    read,
    write: Writes.githubActions(REPOSITORY),
    entriesPerKey: 3,
    ...overrides,
});

export const limits = { key: 1024, fetch: 4096, blob: 256 * 1024, store: 512 * 1024 };

/** A server over in-memory storage, with a private, a second private and a public project. */
export const makeServer = async (storage = Memory.makeMemoryStorage()) => {
    const issuer = await makeIssuer();
    const config = RemoteCacheConfig.layer({
        basePath: "/projects",
        limits,
        projects: [
            project("private", Reads.tokens(Redacted.make(READ_TOKEN), Redacted.make("next-token"))),
            project("other", Reads.tokens(Redacted.make(READ_TOKEN))),
            project("public", Reads.public),
        ],
    });
    const { handler, dispose } = HttpEffect.toWebHandlerLayer(
        handleRequest,
        Layer.mergeAll(config, Memory.layer(storage), issuer.layer)
    );
    return { fetch: (request: Request) => handler(request), dispose, issuer, storage };
};

export const endpoint = (name: string) => `${ORIGIN}/projects/${name}`;

export const memoryTarget = async (): Promise<ConformanceTarget> => {
    const server = await makeServer();
    const readHeaders = { [TOKEN_HEADER]: READ_TOKEN };
    return {
        fetch: server.fetch,
        endpoint: endpoint("private"),
        otherEndpoint: endpoint("other"),
        readHeaders,
        storeHeaders: async () => ({
            ...readHeaders,
            authorization: `Bearer ${await server.issuer.sign(endpoint("private"))}`,
        }),
        forbiddenStoreHeaders: async () => ({
            ...readHeaders,
            authorization: `Bearer ${await server.issuer.sign(endpoint("private"), { repository_id: "999" })}`,
        }),
        entriesPerKey: 3,
        limits,
    };
};
