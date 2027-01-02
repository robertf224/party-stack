import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Effect, Stream } from "effect";
import { Tar } from "effect/encoding";
import { z } from "zod";
import { dockerPath, functionsPath, imageName, manifestType, type Registry } from "./registry.js";
import { runtimeSource } from "./runtimeSource.js";
import type { Publication, PublishedFunction } from "./plan.js";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const descriptor = z.object({ digest, size: z.number().int().nonnegative(), mediaType: z.string() });
const docker = z.object({
    mediaType: z.literal(manifestType),
    schemaVersion: z.literal(2),
    config: descriptor,
    layers: z.array(
        descriptor.extend({ mediaType: z.literal("application/vnd.docker.image.rootfs.diff.tar.gzip") })
    ),
});
const configuration = z.looseObject({
    history: z.array(
        z.looseObject({ created_by: z.string().optional(), empty_layer: z.boolean().nullish() })
    ),
    rootfs: z.object({ type: z.literal("layers"), diff_ids: z.array(digest) }),
});
const coordinate = z.object({
    name: z.literal(imageName),
    apis: z.array(z.unknown()).nonempty(),
    tagOrDigest: z.discriminatedUnion("type", [
        z.object({ type: z.literal("tag"), tag: z.string().regex(/^[\w][\w.-]*$/) }),
        z.object({ type: z.literal("digest"), digest }),
    ]),
});
const runtimeSpec = z.object({
    spec: z.object({
        locator: z.object({
            type: z.literal("typeScriptOsdk"),
            typeScriptOsdk: z.object({
                artifact: z.object({
                    type: z.literal("image"),
                    image: z.object({
                        repositoryRid: z.string(),
                        image: coordinate,
                        imageChunksRepositoryRid: z.string().nullish(),
                    }),
                }),
            }),
        }),
    }),
});
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const checksum = (data: Uint8Array) => "sha256:" + hash(data);

/** A stock Gradle build writes dist, node_modules and metadata after the
 * runtime. Reject an unknown layout instead of inheriting another app. */
export async function loadRuntime(client: Registry, { repositoryRid, runtime }: Publication) {
    const template = await client.json(
        "load the pinned runtime",
        functionsPath + "/" + runtime.functionRid + "/specs/" + runtime.version,
        runtimeSpec
    );
    const {
        image,
        repositoryRid: repo,
        imageChunksRepositoryRid: chunks,
    } = template.spec.locator.typeScriptOsdk.artifact.image;
    if (repo !== repositoryRid || (chunks && chunks !== repositoryRid))
        throw new Error("Use a runtime built in the target repository.");
    const ref = image.tagOrDigest.type === "tag" ? image.tagOrDigest.tag : image.tagOrDigest.digest;
    const manifest = await client.json(
        "read the runtime image",
        dockerPath + "/manifests/" + ref,
        docker,
        undefined,
        { headers: { ...client.headers, accept: manifestType } }
    );
    const config = await client.request(
        "read runtime configuration",
        dockerPath + "/blobs/" + manifest.config.digest,
        { headers: client.headers }
    );
    const data = new Uint8Array(await config.arrayBuffer());
    if (data.length !== manifest.config.size || checksum(data) !== manifest.config.digest)
        throw new Error("Foundry runtime configuration digest mismatch.");
    const parsed = configuration.safeParse(await new Response(data).json().catch(() => undefined));
    if (!parsed.success) throw new Error("Invalid Foundry runtime configuration.");
    const base = parsed.data;
    const count = base.history.filter((item) => !item.empty_layer).length - 1;
    if (
        count < 1 ||
        !base.history.at(-1)?.created_by?.startsWith("functions-typescript-gradle-plugin/") ||
        count + 3 !== manifest.layers.length ||
        base.rootfs.diff_ids.length !== manifest.layers.length
    )
        throw new Error("Unsupported Foundry runtime layout. Pin a stock TypeScript v2 build.");
    return { manifest, base, count, apis: image.apis };
}
type Runtime = Awaited<ReturnType<typeof loadRuntime>>;

function wrapper(fn: PublishedFunction) {
    const connected = Object.keys(fn.grants).length > 0;
    const api = fn.streamed ? "stream" : "invoke";
    const args = JSON.stringify(fn.inputs.map((p) => p.name));
    // Object.fromEntries also handles input names such as __proto__.
    return [
        'import * as code from "../handler.js";',
        "import { " + api + ' } from "../runtime.js";',
        ...(connected
            ? [
                  'import * as sources from "@palantir/functions-sources";',
                  "export const config = {sources:" + JSON.stringify(sourceIds(fn)) + "};",
              ]
            : []),
        "export default function(...args) {",
        " const params = Object.fromEntries(" + args + ".map((name,index)=>[name,args[index]]));",
        " return " +
            api +
            "(code[" +
            JSON.stringify(fn.entry) +
            "],params,Object.fromEntries(" +
            JSON.stringify(Object.entries(fn.grants)) +
            ")" +
            (connected ? ",sources" : "") +
            ");",
        "}",
    ].join("\n");
}
export const sourceIds = (fn: PublishedFunction) =>
    [...new Set(Object.values(fn.grants).map(({ rid }) => rid))].sort();
async function application(fn: PublishedFunction, ontologyRid: string) {
    const folder = "typescript-functions/";
    const root = "app/var/data/" + folder;
    const dist = "dist/functions/" + fn.name + ".js";
    const descriptor = {
        inputs: fn.inputs,
        output: fn.output,
        customTypes: {},
        locator: {
            type: "typescript",
            typescript: {
                sourceFilePath: fn.externalId.stemmaTypeScriptOsdk.filePath,
                transpiledFilePath: folder + dist,
            },
        },
    };
    const functions = JSON.stringify({ functions: [descriptor] });
    const files: Record<string, string> = {
        [root + "package.json"]: JSON.stringify({
            type: "module",
            main: "dist/index.js",
            name: "party-stack-function",
            version: "0.0.0",
        }),
        [root + "dist/index.js"]: "export {};",
        [root + "dist/runtime.js"]: runtimeSource,
        [root + "dist/handler.js"]: fn.code,
        [root + dist]: wrapper(fn),
        [root + "dist/functions.json"]: functions,
        "app/var/conf/functions.json": functions,
        "app/var/conf/metadata.json": JSON.stringify({
            ontologyRids: [ontologyRid],
            objectTypeMetadata: {},
            interfaceTypeMetadata: {},
            magritteSourceMetadata: Object.fromEntries(
                sourceIds(fn).map((rid, i) => [rid, { magritteSourceApiName: "PartyStackSource" + i }])
            ),
        }),
        "app/var/data/aliases.json": JSON.stringify({
            defaults: {
                custom: {},
                models: {},
                egressConnections: {},
                datasets: {},
                mediasets: {},
                streams: {},
            },
            version: 1,
        }),
    };
    const entries = Object.keys(files)
        .sort()
        .map((path) =>
            Tar.file(path, files[path]!, { mode: 0o644, uid: 5002, gid: 5002, mtime: new Date(0) })
        );
    const parts = await Effect.runPromise(
        Stream.fromIterable(entries).pipe(Stream.pipeThroughChannel(Tar.encode()), Stream.runCollect)
    );
    return Buffer.concat(parts);
}
export async function assemble(runtime: Runtime, fn: PublishedFunction, ontologyRid: string) {
    const { manifest, base, count } = runtime;
    const data = await application(fn, ontologyRid);
    const layer = gzipSync(data);
    const config = Buffer.from(
        JSON.stringify({
            ...base,
            rootfs: {
                type: "layers",
                diff_ids: [
                    ...base.rootfs.diff_ids.slice(0, count),
                    base.rootfs.diff_ids[count + 1],
                    checksum(data),
                ],
            },
            history: [
                ...base.history.slice(0, -1),
                { created: "1970-01-01T00:00:00Z", created_by: "party-stack" },
            ],
        })
    );
    const blobs = [
        { bytes: layer, digest: checksum(layer) },
        { bytes: config, digest: checksum(config) },
    ];
    const body = Buffer.from(
        JSON.stringify({
            ...manifest,
            config: { ...manifest.config, digest: checksum(config), size: config.length },
            layers: [
                ...manifest.layers.slice(0, count),
                manifest.layers[count + 1],
                { mediaType: manifest.layers[0]!.mediaType, digest: checksum(layer), size: layer.length },
            ],
        })
    );
    // Documentation, including the stream declaration, is part of this
    // publication even when the implementation bytes have not changed.
    const tag =
        "party-stack-v1-" +
        hash(Buffer.concat([body, Buffer.from(JSON.stringify([runtime.apis, fn.documentation]))]));
    const image = { name: imageName, tagOrDigest: { type: "tag", tag }, apis: runtime.apis };
    // The executor requires a Stemma locator even for direct publications.
    // Identify the packaged source by content without modifying the repository.
    const lines = fn.code.split("\n");
    const sourceProvenance = {
        type: "stemma",
        stemma: {
            repositoryRid: fn.externalId.stemmaTypeScriptOsdk.repositoryRid,
            filePath: fn.externalId.stemmaTypeScriptOsdk.filePath,
            commitHash: hash(Buffer.from(fn.code)).slice(0, 40),
            codeLocation: {
                startLineNumber: 1,
                startColumn: 0,
                endLineNumber: lines.length,
                endColumn: lines.at(-1)!.length,
            },
        },
    };
    return { blobs, body, tag, image, sourceProvenance };
}
export type Image = Awaited<ReturnType<typeof assemble>>;

export async function upload(client: Registry, repositoryRid: string, artifact: Image) {
    const { headers } = client;
    for (const blob of artifact.blobs) {
        const path = dockerPath + "/blobs/uploads/";
        const { uploadIdentifier } = await client.json(
            "start an image upload",
            path,
            z.object({ uploadIdentifier: z.string().min(1) }),
            {},
            { headers }
        );
        const result = await client.request(
            "upload an image layer",
            path + encodeURIComponent(uploadIdentifier) + "?digest=" + blob.digest,
            {
                method: "PUT",
                headers: { ...headers, "content-type": "application/octet-stream" },
                body: blob.bytes,
            }
        );
        await result.body?.cancel();
    }
    const result = await client.request("publish an image", dockerPath + "/manifests/" + artifact.tag, {
        method: "PUT",
        headers: { ...headers, "content-type": manifestType },
        body: artifact.body,
    });
    await result.body?.cancel();
    const indexed = await client.request(
        "index an image",
        "/artifacts/api/manifest/v2/" + repositoryRid + "/indexOciImage",
        {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                imageCoordinate: { name: imageName, reference: artifact.tag },
                imageChunksRepositoryRid: repositoryRid,
            }),
        }
    );
    await indexed.body?.cancel();
}
