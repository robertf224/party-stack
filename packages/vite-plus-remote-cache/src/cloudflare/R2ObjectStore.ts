import { Effect, Option, Stream } from "effect";
import { concat } from "../Cbor.js";
import { Unavailable } from "../Errors.js";
import { ObjectStore } from "../Storage.js";
import type { R2Bucket, R2MultipartUpload, R2UploadedPart } from "@cloudflare/workers-types";

/** R2 multipart parts must share one size of at least 5 MiB, except the last. */
export const PART_SIZE = 5 * 1024 * 1024;

const r2 = <A>(what: string, run: () => Promise<A>) =>
    Effect.tryPromise({
        try: run,
        catch: (cause) => new Unavailable({ message: `R2 ${what} failed.`, cause }),
    });

/**
 * {@link ObjectStore} over an R2 bucket. A body of unknown length is buffered up to one
 * part; a longer one becomes a multipart upload, sent one part at a time.
 */
export const makeR2ObjectStore = (bucket: R2Bucket): ObjectStore["Service"] =>
    ObjectStore.of({
        upload: (name) =>
            Effect.gen(function* () {
                let buffered: Uint8Array[] = [];
                let bufferedSize = 0;
                let size = 0;
                let upload: R2MultipartUpload | undefined;
                let finished = false;
                const parts: R2UploadedPart[] = [];
                yield* Effect.addFinalizer(() =>
                    upload && !finished ? r2("abort", () => upload!.abort()).pipe(Effect.ignore) : Effect.void
                );
                const takePart = () => {
                    const all = concat(buffered, bufferedSize);
                    const part = all.subarray(0, PART_SIZE);
                    const rest = all.subarray(PART_SIZE);
                    buffered = rest.length > 0 ? [rest] : [];
                    bufferedSize = rest.length;
                    return part;
                };
                const sendPart = Effect.fnUntraced(function* (part: Uint8Array) {
                    upload ??= yield* r2("multipart create", () => bucket.createMultipartUpload(name));
                    const current = upload;
                    parts.push(yield* r2("part upload", () => current.uploadPart(parts.length + 1, part)));
                });
                return {
                    write: Effect.fnUntraced(function* (chunk: Uint8Array) {
                        buffered.push(chunk.slice());
                        bufferedSize += chunk.length;
                        size += chunk.length;
                        while (bufferedSize >= PART_SIZE) yield* sendPart(takePart());
                    }),
                    close: Effect.gen(function* () {
                        if (upload === undefined) {
                            const body = concat(buffered, bufferedSize);
                            yield* r2("put", () => bucket.put(name, body));
                        } else {
                            if (bufferedSize > 0) yield* sendPart(takePart());
                            const current = upload;
                            yield* r2("multipart complete", () => current.complete(parts));
                        }
                        finished = true;
                        return size;
                    }),
                };
            }),
        put: (name, bytes) => r2("put", () => bucket.put(name, bytes)).pipe(Effect.asVoid),
        get: (name) =>
            r2("get", () => bucket.get(name)).pipe(
                Effect.map((object) =>
                    object === null
                        ? Option.none()
                        : Option.some({
                              size: object.size,
                              body: Stream.fromReadableStream({
                                  evaluate: () => object.body as unknown as ReadableStream<Uint8Array>,
                                  onError: (cause) => new Unavailable({ message: "R2 read failed.", cause }),
                              }),
                          })
                )
            ),
        getBytes: (name) =>
            r2("get", async () => {
                const object = await bucket.get(name);
                return object === null
                    ? Option.none()
                    : Option.some(new Uint8Array(await object.arrayBuffer()));
            }),
        delete: (names) =>
            names.length === 0
                ? Effect.void
                : Effect.forEach(
                      // R2 deletes at most 1,000 keys per call.
                      Array.from({ length: Math.ceil(names.length / 1000) }, (_, i) =>
                          names.slice(i * 1000, (i + 1) * 1000)
                      ),
                      (batch) => r2("delete", () => bucket.delete(batch)),
                      { discard: true }
                  ),
    });
