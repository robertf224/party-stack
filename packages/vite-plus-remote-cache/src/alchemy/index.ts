import { Bucket, ReadWriteBucket, ReadWriteBucketBinding } from "@alchemy.run/cloudflare/R2";
import {
    DurableObject,
    DurableObjectState,
    Worker,
    type WorkerDomainConfig,
} from "@alchemy.run/cloudflare/Workers";
import { Effect, Layer, Scope } from "effect";
import { layer as accessLayer } from "../Access.js";
import * as Cloudflare from "../cloudflare/index.js";
import { handleRequest, RemoteCacheConfig, type Project } from "../Server.js";
import type { Limits } from "../Limits.js";
import type { ConfigError } from "effect/Config";

const DAY_SECONDS = 24 * 60 * 60;

export interface RemoteTaskCacheProps {
    /** `import.meta.url` of the module whose default export is this Worker. */
    readonly main: string;
    /**
     * The projects to serve. Pass an Effect to read secrets, such as read tokens from
     * `Config.Redacted`: Alchemy binds them to the Worker as secrets.
     */
    readonly projects: ReadonlyArray<Project> | Effect.Effect<ReadonlyArray<Project>, ConfigError>;
    readonly limits?: Partial<Limits> | undefined;
    /** A path prefix in front of every project, such as `/projects`. */
    readonly basePath?: string | undefined;
    /** The Worker's script name, which also names its workers.dev URL. Defaults to Alchemy's name for the stage. */
    readonly workerName?: string | undefined;
    /** A custom domain. Without one, the Worker serves on workers.dev. */
    readonly domain?: string | WorkerDomainConfig | undefined;
}

type IndexShape = {
    readonly lookup: Cloudflare.IndexObjectMethods["lookup"];
    readonly publish: Cloudflare.IndexObjectMethods["publish"];
};

/**
 * A Vite+ remote task cache on Cloudflare: a Worker that serves the protocol, a Durable
 * Object with each project's index, and an R2 bucket of blobs and large values.
 *
 * The bucket's lifecycle rule deletes objects two days after the longest retention, a
 * backstop for objects that collection missed. The bucket is private; reads go through the
 * Worker and each project's access policy.
 *
 * ```ts
 * // worker.ts
 * export default RemoteTaskCache("BuildCache", {
 *     main: import.meta.url,
 *     projects: Effect.gen(function* () {
 *         const token = yield* Config.Redacted("BUILD_CACHE_TOKEN");
 *         return [{ name: "app", read: Reads.tokens(token), write: Writes.githubActions({ repositoryId, repositoryOwnerId }) }];
 *     }),
 * });
 * ```
 */
export const RemoteTaskCache = (name: string, props: RemoteTaskCacheProps) =>
    Worker(
        name,
        {
            main: props.main,
            ...(props.workerName ? { name: props.workerName } : {}),
            ...(props.domain ? { domain: props.domain } : {}),
        },
        // Everything resolves inside the Worker's init, so Alchemy binds the configuration that
        // `projects` reads, such as read tokens, to the Worker as secrets.
        Effect.gen(function* () {
            const projects = Effect.isEffect(props.projects) ? yield* props.projects : props.projects;
            const config = RemoteCacheConfig.make({
                projects,
                limits: props.limits,
                basePath: props.basePath,
            });
            const retentionDays = Math.max(
                ...[...config.projects.values()].map(
                    (project) => project.settings.retentionMs / (DAY_SECONDS * 1000)
                )
            );
            const objects = Bucket(`${name}Objects`, {
                lifecycleRules: [
                    {
                        id: "remote-task-cache",
                        deleteObjectsTransition: {
                            condition: { type: "Age", maxAge: Math.ceil((retentionDays + 2) * DAY_SECONDS) },
                        },
                        abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: DAY_SECONDS } },
                    },
                ],
            });
            const Index = DurableObject<IndexShape>()(
                `${name}Index`,
                Effect.gen(function* () {
                    const bucket = yield* ReadWriteBucket(objects);
                    const state = yield* DurableObjectState;
                    return Effect.gen(function* () {
                        const index = yield* Cloudflare.makeIndexObject(state.raw, yield* bucket.raw).pipe(
                            Effect.orDie
                        );
                        return {
                            lookup: index.lookup,
                            publish: index.publish,
                            alarm: () =>
                                index.alarm.pipe(
                                    Effect.catch((error) => Effect.logWarning("Collection failed", error))
                                ),
                        };
                    });
                }).pipe(Effect.provide(ReadWriteBucketBinding))
            );
            const bucket = yield* ReadWriteBucket(objects);
            const indexes = yield* Index;
            // Built once per isolate, so GitHub's key set is cached across requests.
            const access = yield* Layer.buildWithScope(accessLayer, Scope.makeUnsafe()).pipe(Effect.orDie);
            return {
                fetch: Effect.gen(function* () {
                    const raw = yield* bucket.raw;
                    return yield* handleRequest.pipe(
                        Effect.provide(
                            Layer.mergeAll(
                                Layer.succeed(RemoteCacheConfig, config),
                                Layer.succeedContext(access),
                                Cloudflare.layer({
                                    bucket: raw,
                                    index: (project) => indexes.getByName(project),
                                })
                            )
                        )
                    );
                }),
            };
        }).pipe(Effect.provide(ReadWriteBucketBinding))
    );
