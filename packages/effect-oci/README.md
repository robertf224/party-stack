# Effect OCI

`@party-stack/effect-oci` pushes and pulls container images, artifacts and Helm charts with OCI
registries, in Effect and without the `crane`, `oras` or `helm` binaries. It speaks the
distribution API over any `HttpClient`, and reads and writes files through `FileSystem`.

```ts
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { HelmChart, OciArtifact, OciImage, OciRegistry, credentials } from "@party-stack/effect-oci";
import { Effect, Layer } from "effect";

const RegistryLive = OciRegistry.layer({
    credentials: {
        "ghcr.io": credentials(process.env.GITHUB_ACTOR!, process.env.GITHUB_TOKEN!),
        "cgr.dev": credentials(process.env.CHAINGUARD_USERNAME!, process.env.CHAINGUARD_PASSWORD!),
    },
}).pipe(Layer.provide(NodeHttpClient.layerUndici));

const release = Effect.gen(function* () {
    yield* OciImage.publish({
        from: "cgr.dev/chainguard/node:latest",
        to: "ghcr.io/acme/app:1.2.3",
        copy: [{ source: "dist/server", destination: "/app" }],
        config: {
            cmd: ["start.mjs"],
            workdir: "/app",
            user: "5000",
            env: { PORT: "8080" },
            exposedPorts: [8080],
            labels: { "org.opencontainers.image.source": "https://github.com/acme/app" },
        },
    });
    yield* OciArtifact.push({
        to: "ghcr.io/acme/app-bundle:1.2.3",
        paths: ["dist/worker", "wrangler.jsonc"],
    });
    yield* HelmChart.push({ directory: "helm-chart", version: "1.2.3", repository: "oci://ghcr.io/acme" });
}).pipe(Effect.provide(Layer.merge(RegistryLive, NodeServices.layer)));
```

## Images

`OciImage.publish` is `crane mutate`: it takes a base image, adds a layer per `copy`, changes the
runtime config, and pushes the result with the base image's layers. From a multi-platform base it
takes one platform, `linux/amd64` unless `platform` says otherwise. Base layers are mounted when
both images live in one registry and streamed across otherwise, and nothing is uploaded that the
target already has.

Layers are reproducible: entries are sorted, times are the Unix epoch, and files belong to root
unless a `copy` sets `uid` and `gid`. Publishing the same files twice gives the same digest.

## Artifacts

`OciArtifact.push` and `OciArtifact.pull` use the ORAS CLI's layout, so either side can be `oras`: each
path becomes a layer titled with its relative path, a directory as a gzipped tar marked for
unpacking. Pulling refuses titles and archive entries, symlinks included, that would land outside
the output directory.

## Helm charts

`HelmChart.pack` and `HelmChart.push` do what `helm package` and `helm push` do: the chart is a
`.tgz` under its name, honouring `.helmignore`, with Chart.yaml's version replaced, pushed as
`<repository>/<name>:<version>`. Charts with dependencies need them vendored in `charts/` first.

## The registry

`OciRegistry` is the distribution API itself: `resolve`, `getManifest`, `putManifest`, `hasBlob`,
`getBlob`, `pushBlob` and `mountBlob`, by `OciReference` (parse one with `OciReference.parse`). It logs in the way registries ask, with a
bearer token from the registry's token endpoint or basic auth, anonymously when it has no
credentials for a registry, and reuses tokens until they are rejected. Blobs stream, and their
digests and sizes are checked as they arrive. Loopback registries such as `localhost:5000` are
spoken to over plain HTTP. `OciBlob` builds on it: `pushBytes`, `pushFile`, `readBytes` and `copy`.

Any `HttpClient` works for pulls. For pushes in Node, use `NodeHttpClient.layerUndici` or
`layerNodeHttp`: they send a streamed blob with its `Content-Length`, while `fetch` drops the
length and sends it chunked, which some registries refuse.

## Errors

Registry operations fail with one `OciError`, whose `reason` says how to recover: `NotFound`,
`Validation`, `Unsupported`, `Unauthenticated`, `PermissionDenied`, `Corruption`, `Retryable` or
`Unknown`. Reasons come from the registry's error codes, then its HTTP status.

```ts
const existing = registry.getManifest(reference).pipe(
    Effect.map(Option.some),
    Effect.catchReason("OciError", "NotFound", () => Effect.succeedNone),
    Effect.retry({ times: 3, while: (error) => error.reason._tag === "Retryable" })
);
```

File system failures stay `PlatformError`s.

## Testing

`@party-stack/effect-oci/testing` is an in-memory registry behind an `HttpClient`, with logins,
upload sessions, mounts and storage redirects, and a `MemoryRegistry` service to inspect it.
