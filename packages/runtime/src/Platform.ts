import { Context, Effect, Layer, LayerMap, Schema } from "effect";
import { Runtime } from "./Runtime.js";
import { RuntimePartition, RuntimePartitionSchema } from "./RuntimePartition.js";
import type { Executor } from "./Executor.js";
import type { Geolocation } from "./Geolocation.js";
import type { RuntimeService } from "./Runtime.js";
import type { RuntimeAcquisitionError } from "./types.js";
import type { BrowserAuthentication } from "./types.js";
import type { Scope } from "effect";

/** Platform configuration supplies a Layer; partition identity is an Effect requirement. */
export type RuntimeLayer = Layer.Layer<Runtime, RuntimeAcquisitionError, RuntimePartition>;
/** Platform capabilities plus lazy partition acquisition; creating this Layer opens no storage. */
export type PlatformLayer = Layer.Layer<Platform, RuntimeAcquisitionError>;

/**
 * HTTPS destinations the operator has approved for hosted code. Listing
 * a destination in a package never grants access. Custom transports must
 * honor the Request's target, redirect policy, credentials and cancellation.
 * Bump the version when changing transport or credential behavior.
 */
export type PlatformEgress = {
    readonly origins: readonly string[];
} & (
    | { readonly fetch?: never; readonly version?: never }
    | { readonly fetch: (request: Request) => Promise<Response>; readonly version: string }
);

type Acquire = (
    partition: RuntimePartition["Service"]
) => Effect.Effect<RuntimeService, RuntimeAcquisitionError, Scope.Scope>;

/** Scoped partition acquisition for installations that open multiple ontologies. */
export class Platform extends Context.Service<
    Platform,
    {
        readonly browserAuthentication?: BrowserAuthentication;
        readonly geolocation?: Geolocation;
        readonly executor?: Executor;
        readonly egress?: PlatformEgress;
        readonly acquire: Acquire;
        /** Optional stores explicitly granted by deployment configuration. */
        readonly stores?: ReadonlyMap<string, Acquire>;
    }
>()("@party-stack/runtime/Platform") {
    /** Route a named store through another platform's scoped acquisition.
     * Reuse its partition cache, alarm and blob configuration. The default
     * platform still supplies host state, device authentication and location. */
    static readonly withStorage =
        <ES>(name: string, store: Layer.Layer<Platform, ES>) =>
        <E, R>(base: Layer.Layer<Platform, E, R>): Layer.Layer<Platform, E | ES, R> =>
            Layer.effect(
                Platform,
                Effect.gen(function* () {
                    const current = yield* Platform;
                    if (!name.trim() || current.stores?.has(name))
                        return yield* Effect.die(new TypeError("Empty or duplicate storage name."));
                    const target = Context.get(yield* Layer.build(store), Platform);
                    const stores = new Map(current.stores);
                    stores.set(name, target.acquire.bind(target));
                    return Platform.of({ ...current, stores });
                })
            ).pipe(Layer.provide(base));

    static readonly layer = (
        platform: RuntimeLayer,
        options: {
            readonly browserAuthentication?: BrowserAuthentication;
            readonly geolocation?: Geolocation;
            readonly executor?: Executor;
            readonly egress?: PlatformEgress;
        } = {}
    ) =>
        Layer.effect(
            Platform,
            Effect.gen(function* () {
                const codec = Schema.fromJsonString(RuntimePartitionSchema);
                const encode = Schema.encodeSync(codec);
                const decode = Schema.decodeUnknownSync(codec);
                const partitions = yield* LayerMap.make((key: string) =>
                    Layer.fresh(platform).pipe(Layer.provide(Layer.succeed(RuntimePartition)(decode(key))))
                );
                return Platform.of({
                    browserAuthentication: options.browserAuthentication,
                    geolocation: options.geolocation,
                    executor: options.executor,
                    egress:
                        options.egress &&
                        Object.freeze({
                            ...options.egress,
                            origins: Object.freeze([...options.egress.origins]),
                        }),
                    acquire: Effect.fnUntraced(function* (partition) {
                        const context = yield* partitions.contextEffect(encode(partition));
                        return Context.get(context, Runtime);
                    }),
                });
            })
        );
}
