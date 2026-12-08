import { Effect, Schema } from "effect";
import { OciError, Unsupported, Validation } from "./OciError.js";
import * as OciMediaType from "./OciMediaType.js";
import type { OciReference } from "./OciReference.js";

const Annotations = Schema.Record(Schema.String, Schema.String);

/** The platform an image in an index runs on. */
export const Platform = Schema.Struct({
    architecture: Schema.String,
    os: Schema.String,
    "os.version": Schema.optional(Schema.String),
    "os.features": Schema.optional(Schema.Array(Schema.String)),
    variant: Schema.optional(Schema.String),
});
export type Platform = typeof Platform.Type;

/** Content by digest: what manifests use to point at configs, layers and other manifests. */
export const Descriptor = Schema.Struct({
    mediaType: Schema.String,
    digest: Schema.String,
    size: Schema.Int,
    urls: Schema.optional(Schema.Array(Schema.String)),
    annotations: Schema.optional(Annotations),
    /** The content itself, base64 encoded, for small blobs such as the empty config. */
    data: Schema.optional(Schema.String),
    artifactType: Schema.optional(Schema.String),
    platform: Schema.optional(Platform),
});
export type Descriptor = typeof Descriptor.Type;

/** An image manifest: a config and layers. OCI and Docker schema 2 manifests share this shape. */
export const ImageManifest = Schema.Struct({
    schemaVersion: Schema.Literal(2),
    mediaType: Schema.optional(Schema.String),
    artifactType: Schema.optional(Schema.String),
    config: Descriptor,
    layers: Schema.Array(Descriptor),
    subject: Schema.optional(Descriptor),
    annotations: Schema.optional(Annotations),
});
export type ImageManifest = typeof ImageManifest.Type;

/** An image index or Docker manifest list: a manifest per platform. */
export const ImageIndex = Schema.Struct({
    schemaVersion: Schema.Literal(2),
    mediaType: Schema.optional(Schema.String),
    artifactType: Schema.optional(Schema.String),
    manifests: Schema.Array(Descriptor),
    subject: Schema.optional(Descriptor),
    annotations: Schema.optional(Annotations),
});
export type ImageIndex = typeof ImageIndex.Type;

/** The empty config `{}`, for artifacts without one. */
export const emptyConfig: Descriptor = {
    mediaType: OciMediaType.OciEmpty,
    digest: "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    size: 2,
    data: "e30=",
};

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/** Serialize a manifest or config. The bytes are what its digest is taken over. */
export const encode = (value: unknown): Uint8Array => textEncoder.encode(JSON.stringify(value));

const decodeJson =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, operation: string) =>
    (bytes: Uint8Array, reference: OciReference): Effect.Effect<S["Type"], OciError> =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(textDecoder.decode(bytes)).pipe(
            Effect.mapError(
                (issue) =>
                    new OciError({
                        operation,
                        target: reference.toString(),
                        reason: new Validation({ message: `Malformed manifest: ${issue.message}` }),
                    })
            )
        );

/** Decode an image manifest's bytes. */
export const decodeManifest = decodeJson(ImageManifest, "decodeManifest");

/** Decode an image index's bytes. */
export const decodeIndex = decodeJson(ImageIndex, "decodeIndex");

/** Parse `os/arch[/variant]`, as in `linux/amd64` or `linux/arm64/v8`. */
export const parsePlatform = (platform: string): Platform => {
    const [os = "", architecture = "", variant] = platform.split("/");
    return variant === undefined ? { os, architecture } : { os, architecture, variant };
};

/** Whether an index entry's platform is `wanted`. A wanted variant must match; an unset one matches any. */
export const matchesPlatform = (candidate: Platform | undefined, wanted: Platform): boolean =>
    candidate !== undefined &&
    candidate.os === wanted.os &&
    candidate.architecture === wanted.architecture &&
    (wanted.variant === undefined || candidate.variant === wanted.variant);

/** The entry of `index` for `platform`, failing with `NotFound`-like `Unsupported` when it has none. */
export const selectPlatform = (
    index: ImageIndex,
    platform: Platform,
    reference: OciReference
): Effect.Effect<Descriptor, OciError> => {
    const match = index.manifests.find(
        (entry) => OciMediaType.isManifest(entry.mediaType) && matchesPlatform(entry.platform, platform)
    );
    return match === undefined
        ? Effect.fail(
              new OciError({
                  operation: "selectPlatform",
                  target: reference.toString(),
                  reason: new Unsupported({
                      message: `No image for ${platform.os}/${platform.architecture}${platform.variant === undefined ? "" : `/${platform.variant}`}. It has ${index.manifests
                          .flatMap((entry) =>
                              entry.platform === undefined
                                  ? []
                                  : [`${entry.platform.os}/${entry.platform.architecture}`]
                          )
                          .join(", ")}.`,
                  }),
              })
          )
        : Effect.succeed(match);
};
