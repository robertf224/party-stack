import { Layer, Redacted } from "effect";
import { HttpEffect } from "effect/http";
import { Reads, TOKEN_HEADER, Writes, type ReadAccess } from "../Access.js";
import * as Memory from "../Memory.js";
import { handleRequest, RemoteCacheConfig, type Project } from "../Server.js";
import { makeIssuer, REPOSITORY } from "./issuer.js";
import type { ConformanceTarget } from "./conformance.js";

export const ORIGIN = "https://cache.test";
export const READ_TOKEN = "read-token";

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
