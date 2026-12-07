import { DurableObject } from "cloudflare:workers";
import { Effect, Layer, Redacted } from "effect";
import { HttpEffect } from "effect/http";
import { Jwks, Reads, Writes } from "../Access.js";
import * as Cloudflare from "../cloudflare/index.js";
import { handleRequest, RemoteCacheConfig } from "../Server.js";
import { WORKER_LIMITS } from "./workerLimits.js";
import type { DurableObjectNamespace, DurableObjectState, R2Bucket } from "@cloudflare/workers-types";

/*
 * The test Worker for Miniflare: the same Cloudflare storage the Alchemy resource deploys,
 * hosted by plain Workers classes.
 */

interface Env {
    readonly OBJECTS: R2Bucket;
    readonly INDEX: DurableObjectNamespace<IndexObject>;
}

const REPOSITORY = { repositoryId: "1001", repositoryOwnerId: "2002" };

export class IndexObject extends DurableObject<Env> {
    readonly #index: ReturnType<typeof Cloudflare.makeIndexObject>;
    constructor(state: DurableObjectState, env: Env) {
        super(state as never, env);
        this.#index = Cloudflare.makeIndexObject(state, env.OBJECTS);
    }
    lookup(...args: Parameters<Cloudflare.IndexObjectMethods["lookup"]>) {
        return Effect.runPromise(this.#index.lookup(...args));
    }
    publish(...args: Parameters<Cloudflare.IndexObjectMethods["publish"]>) {
        return Effect.runPromise(this.#index.publish(...args));
    }
    override alarm() {
        return Effect.runPromise(this.#index.alarm);
    }
    collectNow() {
        return Effect.runPromise(this.#index.alarm);
    }
}

let handler: ((request: Request) => Promise<Response>) | undefined;

export default {
    fetch(request: Request, env: Env) {
        handler ??= HttpEffect.toWebHandlerLayer(
            handleRequest,
            Layer.mergeAll(
                RemoteCacheConfig.layer({
                    basePath: "/projects",
                    limits: WORKER_LIMITS,
                    projects: [
                        {
                            name: "private",
                            read: Reads.tokens(Redacted.make("read-token")),
                            write: Writes.githubActions(REPOSITORY),
                            entriesPerKey: 3,
                        },
                        {
                            name: "other",
                            read: Reads.tokens(Redacted.make("read-token")),
                            write: Writes.githubActions(REPOSITORY),
                            entriesPerKey: 3,
                        },
                    ],
                }),
                Jwks.layer,
                Cloudflare.layer({
                    bucket: env.OBJECTS,
                    index: (project) => {
                        const stub = env.INDEX.getByName(project);
                        return {
                            lookup: (...args) =>
                                Effect.tryPromise(
                                    () => stub.lookup(...args) as Promise<Cloudflare.WireLookup>
                                ),
                            publish: (...args) => Effect.tryPromise(() => stub.publish(...args)),
                        };
                    },
                })
            )
        ).handler;
        return handler(request);
    },
};
