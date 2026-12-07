import { Context, Effect, Layer, Option, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse, MultipartParser } from "effect/http";
import { authorizeRead, authorizeWrite, type ReadAccess, type WriteAccess } from "./Access.js";
import {
    concat,
    decodeFetchRequest,
    decodeStoreMetadata,
    encodeFetched,
    encodeStored,
    type Fetched,
    type StoreMetadata,
} from "./Cbor.js";
import {
    BadRequest,
    NotFound,
    PayloadTooLarge,
    statusOf,
    Unavailable,
    type RemoteCacheError,
} from "./Errors.js";
import { defaultLimits, type Limits } from "./Limits.js";
import { blobObject, valueObject, type IndexSettings } from "./SqlIndex.js";
import { CacheIndex, ObjectStore, projectObject, type ObjectWriter } from "./Storage.js";

const DAY = 24 * 60 * 60 * 1000;

/** One cache namespace, served at `{origin}{basePath}/{name}`. */
export interface Project {
    /** The endpoint's last path segment: lowercase letters, digits and hyphens. */
    readonly name: string;
    readonly read: ReadAccess;
    readonly write: WriteAccess;
    /** Entries kept per key, newest first: 1 to 16, default 8. */
    readonly entriesPerKey?: number | undefined;
    /** Days an entry stays live after it's stored. Default 7. */
    readonly retentionDays?: number | undefined;
    /** Live bytes beyond which the oldest entries are evicted. Default 8 GB. */
    readonly maxBytes?: number | undefined;
    /** Live entries beyond which the oldest are evicted. Default 20,000. */
    readonly maxEntries?: number | undefined;
}

export interface RemoteCacheOptions {
    readonly projects: ReadonlyArray<Project>;
    readonly limits?: Partial<Limits> | undefined;
    /** A path prefix in front of every project, such as `/projects`. Default none. */
    readonly basePath?: string | undefined;
}

export interface ResolvedProject extends Project {
    readonly settings: IndexSettings;
}

/** Grace period for blobs of retired entries, which a client may have just fetched. */
export const RETIRED_GRACE_MS = 10 * 60 * 1000;
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const resolveProject = (project: Project): ResolvedProject => {
    if (!PROJECT_NAME.test(project.name)) throw new Error(`Invalid project name: ${project.name}`);
    const entriesPerKey = project.entriesPerKey ?? 8;
    if (!Number.isInteger(entriesPerKey) || entriesPerKey < 1 || entriesPerKey > 16)
        throw new Error("entriesPerKey must be an integer from 1 to 16.");
    const retentionDays = project.retentionDays ?? 7;
    if (!(retentionDays > 0)) throw new Error("retentionDays must be positive.");
    return {
        ...project,
        settings: {
            entriesPerKey,
            retentionMs: retentionDays * DAY,
            retiredGraceMs: RETIRED_GRACE_MS,
            maxBytes: project.maxBytes ?? 8_000_000_000,
            maxEntries: project.maxEntries ?? 20_000,
        },
    };
};

/** The deployment's projects and limits. */
export class RemoteCacheConfig extends Context.Service<
    RemoteCacheConfig,
    {
        readonly projects: ReadonlyMap<string, ResolvedProject>;
        readonly limits: Limits;
        readonly basePath: string;
    }
>()("@party-stack/vite-plus-remote-cache/Server/RemoteCacheConfig") {
    static readonly make = (options: RemoteCacheOptions): RemoteCacheConfig["Service"] => {
        const projects = new Map<string, ResolvedProject>();
        for (const project of options.projects) {
            if (projects.has(project.name)) throw new Error(`Duplicate project: ${project.name}`);
            projects.set(project.name, resolveProject(project));
        }
        const basePath = (options.basePath ?? "").replace(/\/+$/, "");
        if (basePath !== "" && !/^(\/[A-Za-z0-9._~-]+)+$/.test(basePath))
            throw new Error("Invalid basePath.");
        return { projects, limits: { ...defaultLimits, ...options.limits }, basePath };
    };

    static readonly layer = (options: RemoteCacheOptions) =>
        Layer.sync(RemoteCacheConfig, () => RemoteCacheConfig.make(options));
}

const ROUTE = /^\/([a-z0-9][a-z0-9-]{0,62})\/(fetch|store|blob\/([0-9a-f-]{36}))$/;

const noStore = { "cache-control": "no-store" };

const cbor = (body: Uint8Array) =>
    HttpServerResponse.uint8Array(body, { contentType: "application/cbor", headers: noStore });

const errorResponse = (error: RemoteCacheError) =>
    HttpServerResponse.text(error.message, {
        status: statusOf(error),
        contentType: "text/plain; charset=utf-8",
        headers: noStore,
    });

/** Reads a whole body of at most `limit` bytes. */
const readBody = (request: HttpServerRequest.HttpServerRequest, limit: number) =>
    Effect.gen(function* () {
        const chunks: Uint8Array[] = [];
        let size = 0;
        yield* Stream.runForEach(request.stream, (chunk) => {
            size += chunk.length;
            if (size > limit)
                return Effect.fail(new PayloadTooLarge({ message: "The request body is too large." }));
            chunks.push(chunk);
            return Effect.void;
        }).pipe(
            Effect.catchTag("HttpServerError", () =>
                Effect.fail(new BadRequest({ message: "The request body ended early." }))
            )
        );
        return concat(chunks, size);
    });

const requestUrl = (request: HttpServerRequest.HttpServerRequest): URL => {
    try {
        return new URL(request.originalUrl);
    } catch {
        return Option.getOrElse(HttpServerRequest.toURL(request), () => new URL("http://localhost/"));
    }
};

const fetchEntries = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
    project: ResolvedProject,
    limits: Limits
) {
    const fetched = yield* decodeFetchRequest(yield* readBody(request, limits.fetch), limits);
    const index = yield* CacheIndex;
    const objects = yield* ObjectStore;
    const lookup = yield* index.lookup(project.name, fetched.key, fetched.secondaryKey, project.settings);
    if (lookup === undefined) return yield* new NotFound({ message: "No entry matches." });
    if (lookup.kind === "fallback") return cbor(encodeFetched(lookup));
    const entries: Array<Extract<Fetched, { kind: "exact" }>["entries"][number]> = [];
    for (const entry of lookup.entries) {
        const value =
            entry.value ??
            Option.getOrUndefined(yield* objects.getBytes(projectObject(project.name, entry.valueObject!)));
        // A value collected since the lookup counts as absent.
        if (value !== undefined) entries.push({ value, blobId: entry.blobId });
    }
    if (entries.length === 0) return yield* new NotFound({ message: "No entry matches." });
    return cbor(encodeFetched({ kind: "exact", entries }));
});

const downloadBlob = Effect.fnUntraced(function* (project: ResolvedProject, blobId: string) {
    const objects = yield* ObjectStore;
    const blob = yield* objects.get(projectObject(project.name, blobObject(blobId)));
    if (Option.isNone(blob)) return yield* new NotFound({ message: "The blob is unavailable." });
    return HttpServerResponse.stream(blob.value.body, {
        contentType: "application/octet-stream",
        contentLength: blob.value.size,
        headers: noStore,
    });
});

type MultipartEvent =
    | { readonly _tag: "Field"; readonly name: string; readonly value: Uint8Array }
    | { readonly _tag: "FileStart"; readonly name: string }
    | { readonly _tag: "FileChunk"; readonly chunk: Uint8Array }
    | { readonly _tag: "FileEnd" }
    | { readonly _tag: "Error"; readonly error: MultipartParser.MultipartError }
    | { readonly _tag: "Done" };

const multipartError = (error: MultipartParser.MultipartError): RemoteCacheError =>
    error._tag === "ReachedLimit" && error.limit !== "MaxParts"
        ? new PayloadTooLarge({ message: "A store part exceeds its size limit." })
        : new BadRequest({ message: "The store request is not a valid multipart body." });

const storeEntry = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
    project: ResolvedProject,
    limits: Limits,
    audience: string
) {
    yield* authorizeWrite(project.write, project.read, audience, request.headers.authorization);
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > limits.store)
        return yield* new PayloadTooLarge({ message: "The store request is too large." });
    const contentType = request.headers["content-type"] ?? "";
    if (!/^multipart\/form-data\s*;/i.test(contentType))
        return yield* new BadRequest({ message: "A store must be multipart/form-data." });

    const objects = yield* ObjectStore;
    const index = yield* CacheIndex;
    const events: MultipartEvent[] = [];
    const parser = MultipartParser.make({
        headers: { "content-type": contentType },
        maxParts: 2,
        maxFieldSize: limits.metadata,
        // The parser applies this to every part; the blob's own limit is checked as it streams.
        maxPartSize: Math.max(limits.blob, limits.metadata),
        maxTotalSize: limits.store,
        // Stream the blob; buffer the metadata, which is bounded by `maxFieldSize`.
        isFile: (info) => info.name === "blob",
        onField: (info, value) => events.push({ _tag: "Field", name: info.name, value }),
        onFile: (info) => {
            events.push({ _tag: "FileStart", name: info.name });
            return (chunk) =>
                events.push(chunk === null ? { _tag: "FileEnd" } : { _tag: "FileChunk", chunk });
        },
        onError: (error) => events.push({ _tag: "Error", error }),
        onDone: () => events.push({ _tag: "Done" }),
    });

    // Objects written so far, deleted again if the store fails before publication.
    const staged: string[] = [];
    let metadata: StoreMetadata | undefined;
    let blob: { readonly id: string; writer: ObjectWriter | undefined; size: number } | undefined;
    let done = false;

    const handle = Effect.fnUntraced(function* (event: MultipartEvent) {
        switch (event._tag) {
            case "Field":
                if (event.name !== "metadata" || metadata !== undefined)
                    return yield* new BadRequest({ message: "Unexpected or repeated store part." });
                metadata = yield* decodeStoreMetadata(event.value, limits);
                return;
            case "FileStart": {
                if (blob !== undefined) return yield* new BadRequest({ message: "Repeated blob part." });
                const id = crypto.randomUUID();
                const name = projectObject(project.name, blobObject(id));
                staged.push(name);
                blob = { id, writer: yield* objects.upload(name), size: 0 };
                return;
            }
            case "FileChunk":
                blob!.size += event.chunk.length;
                if (blob!.size > limits.blob)
                    return yield* new PayloadTooLarge({ message: "The blob is too large." });
                return yield* blob!.writer!.write(event.chunk);
            case "FileEnd":
                yield* blob!.writer!.close;
                blob!.writer = undefined;
                return;
            case "Error":
                return yield* multipartError(event.error);
            case "Done":
                done = true;
                return;
        }
    });
    const drain = Effect.gen(function* () {
        while (events.length > 0) yield* handle(events.shift()!);
    });

    const store = Effect.gen(function* () {
        yield* Stream.runForEach(request.stream, (chunk) =>
            Effect.suspend(() => {
                parser.write(chunk);
                return drain;
            })
        ).pipe(
            Effect.catchTag("HttpServerError", () =>
                Effect.fail(new BadRequest({ message: "The request body ended early." }))
            )
        );
        parser.end();
        yield* drain;
        if (!done || metadata === undefined)
            return yield* new BadRequest({ message: "A store needs one metadata part and a complete body." });
        const id = crypto.randomUUID();
        let inline: Uint8Array | null = metadata.value;
        let valueName: string | null = null;
        if (metadata.value.length > limits.inlineValue) {
            valueName = valueObject(id);
            staged.push(projectObject(project.name, valueName));
            yield* objects.put(projectObject(project.name, valueName), metadata.value);
            inline = null;
        }
        yield* index.publish(
            project.name,
            {
                id,
                key: metadata.key,
                secondaryKey: metadata.secondaryKey,
                value: inline,
                valueObject: valueName,
                blobId: blob?.id ?? null,
                bytes: metadata.value.length + (blob?.size ?? 0),
            },
            project.settings
        );
        return cbor(encodeStored(blob?.id ?? null));
    }).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
            duration: limits.storeTimeout,
            orElse: () => Effect.fail(new Unavailable({ message: "The store took too long." })),
        }),
        Effect.onError(() => objects.delete(staged).pipe(Effect.ignore))
    );
    return yield* store;
});

const route = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* RemoteCacheConfig;
    const url = requestUrl(request);
    const path = url.pathname.startsWith(`${config.basePath}/`)
        ? url.pathname.slice(config.basePath.length)
        : "";
    const route = ROUTE.exec(path);
    const project = route ? config.projects.get(route[1]!) : undefined;
    const operation = route?.[2]!.startsWith("blob/") ? "blob" : route?.[2];
    if (!route || !project || url.search !== "" || request.method !== (operation === "blob" ? "GET" : "POST"))
        return yield* new NotFound({ message: "Unknown route." });
    yield* authorizeRead(project.read, request.headers);
    switch (operation) {
        case "fetch":
            return yield* fetchEntries(request, project, config.limits);
        case "blob":
            return yield* downloadBlob(project, route[3]!);
        default:
            return yield* storeEntry(
                request,
                project,
                config.limits,
                `${url.origin}${config.basePath}/${project.name}`
            );
    }
});

/**
 * Serves the remote cache protocol for every configured project: `POST {endpoint}/fetch`,
 * `GET {endpoint}/blob/{id}` and `POST {endpoint}/store`.
 */
export const handleRequest = route.pipe(
    Effect.catch((error) =>
        Effect.as(
            error._tag === "Unavailable" ? Effect.logWarning("Remote cache unavailable", error) : Effect.void,
            errorResponse(error)
        )
    ),
    Effect.catchDefect((defect) =>
        Effect.as(
            Effect.logError("Remote cache request failed", defect),
            HttpServerResponse.text("The operation could not complete.", { status: 500, headers: noStore })
        )
    )
);
