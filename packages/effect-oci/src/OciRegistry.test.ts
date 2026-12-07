import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import * as OciBlob from "./OciBlob.js";
import * as OciMediaType from "./OciMediaType.js";
import * as OciReference from "./OciReference.js";
import { credentials, OciRegistry, type Options, parseChallenge } from "./OciRegistry.js";
import * as Sha256 from "./Sha256.js";
import * as MemoryRegistry from "./testing/index.js";
import type { OciError } from "./OciError.js";

const users = { ci: "secret" };

const registryLayer = (options: Options = {}, memory: MemoryRegistry.Options = {}) =>
    OciRegistry.layer(options).pipe(Layer.provideMerge(MemoryRegistry.layer(memory)));

const privateRegistry = registryLayer(
    { credentials: { "private.test": credentials("ci", "secret") } },
    { registries: { "private.test": { users, redirectBlobs: true } } }
);

const reasonOf = <A>(exit: Exit.Exit<A, OciError>) => {
    const error = Exit.findErrorOption(exit);
    assert.isTrue(Option.isSome(error), "expected a failure");
    return Option.getOrThrow(error).reason._tag;
};

const bytes = (text: string) => new TextEncoder().encode(text);

describe("OciRegistry", () => {
    it("parses login challenges", () => {
        assert.deepStrictEqual(
            parseChallenge(
                'Bearer realm="https://auth.test/token",service="registry.test",scope="repository:a/b:pull,push"'
            ),
            {
                scheme: "bearer",
                params: {
                    realm: "https://auth.test/token",
                    service: "registry.test",
                    scope: "repository:a/b:pull,push",
                },
            }
        );
        assert.deepStrictEqual(parseChallenge('Basic realm="registry"'), {
            scheme: "basic",
            params: { realm: "registry" },
        });
    });

    it.effect("logs in with a token, then reuses it", () =>
        Effect.gen(function* () {
            const app = yield* OciReference.parse("private.test/acme/app");
            const memory = yield* MemoryRegistry.MemoryRegistry;
            const descriptor = yield* OciBlob.pushBytes(app, bytes("hello"), OciMediaType.OciLayerTar);
            assert.isTrue(memory.hasBlob("private.test", "acme/app", descriptor.digest));
            const tokens = memory.requests.filter((request) => request.url.includes("/token"));
            assert.strictEqual(tokens.length, 2, "one login for pulls, one for pushes");
            memory.clearRequests();
            yield* OciBlob.pushBytes(app, bytes("again"), OciMediaType.OciLayerTar);
            assert.isFalse(memory.requests.some((request) => request.url.includes("/token")));
        }).pipe(Effect.provide(privateRegistry))
    );

    it.effect("reports a rejected login as Unauthenticated", () =>
        Effect.gen(function* () {
            const app = yield* OciReference.parse("private.test/acme/app");
            const exit = yield* Effect.exit(OciBlob.pushBytes(app, bytes("hello"), OciMediaType.OciLayerTar));
            assert.strictEqual(reasonOf(exit), "Unauthenticated");
        }).pipe(
            Effect.provide(
                registryLayer(
                    { credentials: { "private.test": credentials("ci", "wrong") } },
                    { registries: { "private.test": { users } } }
                )
            )
        )
    );

    it.effect.prop(
        "returns blobs as they were pushed, through a storage redirect",
        [Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })))],
        ([values]) =>
            Effect.gen(function* () {
                const registry = yield* OciRegistry;
                const app = yield* OciReference.parse("private.test/acme/app");
                const content = Uint8Array.from(values);
                const descriptor = yield* OciBlob.pushBytes(app, content, OciMediaType.OciLayerTar);
                assert.deepStrictEqual(yield* OciBlob.readBytes(app, descriptor), content);
                assert.isTrue(yield* registry.hasBlob(app, descriptor.digest));
            }).pipe(Effect.provide(privateRegistry))
    );

    it.effect("rejects blobs that don't match their digest", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const app = yield* OciReference.parse("registry.test/app");
            const descriptor = yield* OciBlob.pushBytes(app, bytes("hello"), OciMediaType.OciLayerTar);
            const wrongSize = yield* Effect.exit(OciBlob.readBytes(app, { ...descriptor, size: 4 }));
            assert.strictEqual(reasonOf(wrongSize), "Corruption");
            const pushed = yield* Effect.exit(
                registry.pushBlob(app, {
                    digest: Sha256.digestOf(bytes("other")),
                    size: 5,
                    body: bytes("hello"),
                })
            );
            assert.strictEqual(reasonOf(pushed), "Corruption");
        }).pipe(Effect.provide(registryLayer()))
    );

    it.effect("streams uploads with their length", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const memory = yield* MemoryRegistry.MemoryRegistry;
            const app = yield* OciReference.parse("private.test/acme/app");
            const chunks = [bytes("one "), bytes("two "), bytes("three")];
            const all = OciBlob.concat(chunks);
            yield* registry.pushBlob(app, {
                digest: Sha256.digestOf(all),
                size: all.length,
                body: Stream.fromIterable(chunks),
            });
            const put = memory.requests.find((request) => request.method === "PUT");
            assert.isTrue(put?.streamed);
            assert.strictEqual(put?.contentLength, String(all.length));
            assert.deepStrictEqual(memory.blob("private.test", Sha256.digestOf(all)), all);
        }).pipe(Effect.provide(privateRegistry))
    );

    it.effect("fails an upload with its body's own error", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const app = yield* OciReference.parse("registry.test/app");
            const exit = yield* Effect.exit(
                registry.pushBlob(app, {
                    digest: Sha256.digestOf(bytes("x")),
                    size: 1,
                    body: Stream.fail("disk gone" as const),
                })
            );
            assert.deepStrictEqual(Exit.findErrorOption(exit), Option.some("disk gone" as const));
        }).pipe(Effect.provide(registryLayer()))
    );

    it.effect("mounts within a registry and copies across registries", () =>
        Effect.gen(function* () {
            const memory = yield* MemoryRegistry.MemoryRegistry;
            const source = yield* OciReference.parse("private.test/acme/base");
            const sameRegistry = yield* OciReference.parse("private.test/acme/app");
            const otherRegistry = yield* OciReference.parse("registry.test/app");
            const descriptor = yield* OciBlob.pushBytes(source, bytes("layer"), OciMediaType.OciLayerTarGzip);
            memory.clearRequests();
            yield* OciBlob.copy(source, sameRegistry, descriptor);
            assert.isTrue(memory.requests.some((request) => request.url.includes("mount=")));
            assert.isFalse(memory.requests.some((request) => request.method === "PUT"));
            yield* OciBlob.copy(source, otherRegistry, descriptor);
            assert.isTrue(memory.hasBlob("registry.test", "app", descriptor.digest));
        }).pipe(Effect.provide(privateRegistry))
    );

    it.effect("uploads when a mount is declined", () =>
        Effect.gen(function* () {
            const memory = yield* MemoryRegistry.MemoryRegistry;
            const source = yield* OciReference.parse("registry.test/base");
            const target = yield* OciReference.parse("registry.test/app");
            const descriptor = yield* OciBlob.pushBytes(source, bytes("layer"), OciMediaType.OciLayerTarGzip);
            yield* OciBlob.copy(source, target, descriptor);
            assert.isTrue(memory.hasBlob("registry.test", "app", descriptor.digest));
            assert.isTrue(memory.requests.some((request) => request.method === "DELETE"));
        }).pipe(Effect.provide(registryLayer({}, { registries: { "registry.test": { mounts: false } } })))
    );

    it.effect("puts, resolves and gets manifests", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const app = yield* OciReference.parse("private.test/acme/app:1.0");
            assert.isTrue(Option.isNone(yield* registry.resolve(app)));
            const missing = yield* Effect.exit(registry.getManifest(app));
            assert.strictEqual(reasonOf(missing), "NotFound");
            const config = yield* OciBlob.pushBytes(app, bytes("{}"), OciMediaType.OciEmpty);
            const manifestBytes = bytes(
                JSON.stringify({ schemaVersion: 2, mediaType: OciMediaType.OciManifest, config, layers: [] })
            );
            const put = yield* registry.putManifest(app, {
                mediaType: OciMediaType.OciManifest,
                bytes: manifestBytes,
            });
            assert.deepStrictEqual(yield* registry.resolve(app), Option.some(put));
            const byDigest = yield* registry.getManifest(app.withDigest(put.digest));
            assert.deepStrictEqual(byDigest.descriptor, put);
            assert.deepStrictEqual(byDigest.bytes, manifestBytes);
        }).pipe(Effect.provide(privateRegistry))
    );

    it.effect("rejects a manifest that names a missing blob", () =>
        Effect.gen(function* () {
            const registry = yield* OciRegistry;
            const app = yield* OciReference.parse("registry.test/app:1.0");
            const config = {
                mediaType: OciMediaType.OciEmpty,
                digest: Sha256.digestOf(bytes("{}")),
                size: 2,
            };
            const exit = yield* Effect.exit(
                registry.putManifest(app, {
                    mediaType: OciMediaType.OciManifest,
                    bytes: bytes(JSON.stringify({ schemaVersion: 2, config, layers: [] })),
                })
            );
            assert.strictEqual(reasonOf(exit), "Validation");
        }).pipe(Effect.provide(registryLayer()))
    );
});
