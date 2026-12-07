import { DurableObject } from "cloudflare:workers";
import { Effect, Layer, Redacted, Scope } from "effect";
import { HttpEffect } from "effect/http";
import { layer as accessLayer, Reads, Writes } from "../Access.js";
import * as Cloudflare from "../cloudflare/index.js";
import { handleRequest, RemoteCacheConfig } from "../Server.js";
import { REPOSITORY } from "./issuer.js";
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

type IndexObjectImpl = Effect.Success<ReturnType<typeof Cloudflare.makeIndexObject>>;

export class IndexObject extends DurableObject<Env> {
    readonly #index: Promise<IndexObjectImpl>;
    constructor(state: DurableObjectState, env: Env) {
        super(state as never, env);
        // The SQL client lives as long as the object.
        this.#index = Effect.runPromise(
            Cloudflare.makeIndexObject(state, env.OBJECTS).pipe(Scope.provide(Scope.makeUnsafe()))
        );
        void state.blockConcurrencyWhile(() => this.#index);
    }
    async lookup(...args: Parameters<Cloudflare.IndexObjectMethods["lookup"]>) {
        return Effect.runPromise((await this.#index).lookup(...args));
    }
    async publish(...args: Parameters<Cloudflare.IndexObjectMethods["publish"]>) {
        return Effect.runPromise((await this.#index).publish(...args));
    }
    override async alarm() {
        return Effect.runPromise((await this.#index).alarm);
    }
    async collectNow() {
        return Effect.runPromise((await this.#index).alarm);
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
                accessLayer,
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
