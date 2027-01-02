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

/** A platform allows complete HTTPS origins or narrower grants from an
 * operator. A package cannot approve its own access. The same transport
 * handles all approved requests. It never selects accounts or reads data. */
export interface PlatformEgress {
    readonly allow: readonly (
        | string
        | {
              readonly ingress?: never;
              readonly origin: string;
              readonly methods: readonly string[];
              readonly pathPrefix: string;
              readonly webSocket?: boolean;
              /** Permit reviewed deployments to issue scoped grants to other code. */
              readonly delegation?: true;
          }
    )[];
    /** Required for custom transports. Change this when transport semantics change. */
    readonly version?: string;
    /** Preserve the target, redirect mode, credentials and cancellation signal. */
    readonly fetch?: (request: Request) => Effect.Effect<Response, unknown, Scope.Scope>;
    /** Open only the supplied WSS URL. Never follow redirects, send ambient
     * credentials or expose the handshake to application code. */
    readonly createWebSocket?: (
        url: string,
        handshake: {
            readonly headers?: Readonly<Record<string, string>>;
            readonly protocols?: readonly string[];
        }
    ) => Effect.Effect<WebSocket, unknown, Scope.Scope>;
}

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
                            allow: Object.freeze(
                                options.egress.allow.map((permission) =>
                                    typeof permission === "string"
                                        ? permission
                                        : Object.freeze({
                                              origin: permission.origin,
                                              methods: Object.freeze([...permission.methods]),
                                              pathPrefix: permission.pathPrefix,
                                              webSocket: permission.webSocket,
                                              ...(permission.delegation === true && {
                                                  delegation: true as const,
                                              }),
                                          })
                                )
                            ),
                        }),
                    acquire: Effect.fnUntraced(function* (partition) {
                        const context = yield* partitions.contextEffect(encode(partition));
                        return Context.get(context, Runtime);
                    }),
                });
            })
        );
}
