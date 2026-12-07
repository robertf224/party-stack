# Vite+ remote cache

`@party-stack/vite-plus-remote-cache` is a server for [Vite+'s remote task cache](https://viteplus.dev/guide/remote-caching), written with Effect. CI jobs replay the check, build and test results that another job already produced.

```ts
// worker.ts
import { Reads, Writes } from "@party-stack/vite-plus-remote-cache";
import { RemoteTaskCache } from "@party-stack/vite-plus-remote-cache/alchemy";
import { Config, Effect } from "effect";

export default RemoteTaskCache("BuildCache", {
    main: import.meta.url,
    projects: Effect.gen(function* () {
        const token = yield* Config.Redacted("BUILD_CACHE_TOKEN");
        return [
            {
                name: "app",
                read: Reads.tokens(token),
                write: Writes.githubActions({ repositoryId: "123", repositoryOwnerId: "456" }),
                retentionDays: 30,
            },
        ];
    }),
});
```

Deploy it in an [Alchemy](https://alchemy.run) stack, then point Vite+ at `{url}/app`:

```ts
// vite.config.ts
export default defineConfig({
    run: {
        cache: {
            remote: process.env.BUILD_CACHE_TOKEN
                ? {
                      url: "https://build-cache.example.workers.dev/app",
                      headers: { "X-Cache-Token": process.env.BUILD_CACHE_TOKEN },
                  }
                : {},
        },
    },
});
```

In GitHub Actions, run with `VP_REMOTE_CACHE=read` on pull requests and `read-write` on the branches that may store, with `permissions: id-token: write`.

## Projects and access

A deployment serves several projects, each at `{origin}{basePath}/{name}` with its own entries, objects and policy. A project can't see another's data.

- **Reads** are `Reads.public`, open to anyone, or `Reads.tokens(...)`, where every request must send one of the tokens in `X-Cache-Token`. List two tokens while rotating. The header isn't `Authorization`, because setting that turns off Vite+'s GitHub OIDC.
- **Writes** are `Writes.githubActions(...)`. A store needs a GitHub Actions OIDC token minted for the project's endpoint, from the repository's numeric ID and owner ID. Pushes, schedules and manual runs on `refs` (default `refs/heads/main`) may store. Pull requests that target `refs` may store too, with `pullRequests: true`.
- **Public-repo rule:** a public project accepts stores only from public repositories, so a private repository's outputs never become public.
- **Retention and limits:** entries stay live for `retentionDays` (default 7). A key keeps its newest `entriesPerKey` entries (default 8). Beyond `maxBytes` or `maxEntries`, the oldest entries are evicted to make room. A full cache never refuses a store.

## Protocol

The server implements the protocol of Vite+'s client, `vt_remote_cache`:

- `POST {endpoint}/fetch` takes CBOR `{ key, secondary_key }`. It returns `{ kind: "exact", entries }`, the key's entries newest first, or `{ kind: "fallback", key }`, the key that the secondary key was last stored with, or `404`.
- `POST {endpoint}/store` takes a multipart body: a CBOR `metadata` part `{ key, secondary_key, value }` and an optional `blob` part. It returns `{ blob_id }`.
- `GET {endpoint}/blob/{id}` returns a blob.

Behavior follows the RFCs of the [reference server](https://github.com/voidzero-dev/vite-plus-remote-cache-cloudflare). Errors are plain text with status `400`, `401`, `403`, `404`, `413` or `503`. Size limits default to the reference server's: 16 KiB keys, 4 MiB values, 64 MiB blobs and 72 MiB stores.

## Layers

`handleRequest` serves the protocol from three services:

- `RemoteCacheConfig`: projects and limits.
- `CacheIndex`: each project's entries.
- `ObjectStore`: blobs and values larger than `limits.inlineValue`.

Index logic lives in `makeSqlIndex`, written once with Effect SQL against any SQLite `SqlClient`, with its schema in an Effect SQL migration. OIDC verification uses `effect/jose` with GitHub's key set, and token checks use `effect/crypto`.

- **`/cloudflare`:**
    - Each project's index is a SQLite Durable Object, which serializes its writes. Its alarm collects expired entries and deletes their objects.
    - Objects live in R2. A blob of unknown length streams into a multipart upload, sent one 5 MiB part at a time.
- **`/alchemy`:** `RemoteTaskCache` declares the Worker, the Durable Object and a private R2 bucket. The bucket's lifecycle rule removes objects two days after the longest retention, a backstop for anything collection missed.
- **`/memory`:** keeps everything in process, on `@effect/sql-sqlite-node` in memory, for tests.

## Tests

A black-box conformance suite (`src/testing/conformance.ts`) talks to a server only over HTTP. It runs against the in-memory layers, and in Miniflare against the Cloudflare layers with local R2 and Durable Objects. A property test checks the index against a model of the protocol's rules.
