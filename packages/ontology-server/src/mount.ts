import { BackendError } from "@party-stack/ontology-backend";
import { hostingOntology, openHosting } from "@party-stack/ontology-host";
import { isBoundOntology } from "@party-stack/ontology-host/projection";
import { router } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Effect, Schema, Stream, type Scope } from "effect";
import { headers, error, type Mount, type IngressContext, type Publication, type Reply } from "./listener.js";
import type { BoundOntology, Host } from "@party-stack/ontology-host";
import type { HttpInput, HttpEndpoint, HttpRouter } from "@party-stack/ontology-spec";

const json = (value: unknown) => Response.json(value, { headers });
const maxBytes = 1024 * 1024;
const bodyOf = (request: Request) =>
    Effect.tryPromise({
        try: async (signal) => {
            if (!request.body) return new Uint8Array();
            const reader = request.body.getReader();
            // Backpressure alone doesn't limit how much of a signed webhook we retain.
            let size = 0;
            let buffer = new Uint8Array(0);
            const abort = () => {
                void reader.cancel().catch(() => {});
            };
            signal.addEventListener("abort", abort, { once: true });
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const next = size + value.byteLength;
                    if (next > maxBytes) {
                        abort();
                        return;
                    }
                    if (next > buffer.length) {
                        const larger = new Uint8Array(Math.min(maxBytes, Math.max(next, buffer.length * 2)));
                        larger.set(buffer);
                        buffer = larger;
                    }
                    buffer.set(value, size);
                    size = next;
                }
            } finally {
                signal.removeEventListener("abort", abort);
                reader.releaseLock();
            }
            return buffer.subarray(0, size);
        },
        catch: () => error(400),
    });
const readJson = (body: Uint8Array) =>
    Effect.try({
        try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown,
        catch: () => error(400),
    });

type Result = Effect.Effect<Reply, Response | BackendError, Scope.Scope>;
export interface IngressRequest {
    /** Metadata only. The exact original body is supplied separately for verification. */
    readonly request: Request;
    readonly body: Uint8Array;
    readonly params: IngressContext["params"];
}
type Admit = (input: IngressRequest) => Effect.Effect<BoundOntology, BackendError, Scope.Scope>;

/** Each request gets its own authenticated view. Endpoint descriptions contain
 * no session, host name, credentials or backend pointers. */
export function mount(router: HttpRouter, open: Admit, publication?: Publication): Mount {
    return {
        endpoints: Object.entries(router.routes).map(([path, spec]) => ({
            path,
            method: spec.method ?? "POST",
            ...(publication !== undefined && { publication }),
            ...(spec.stream && { stream: spec.stream }),
            fetch: (request, context) =>
                Effect.gen(function* () {
                    let body: Uint8Array = new Uint8Array();
                    if (request.method !== "GET") {
                        if (!/^application\/json(?:\s*;|$)/iu.test(request.headers.get("content-type") ?? ""))
                            return error(415);
                        const payload = yield* bodyOf(request);
                        if (!payload) return error(413);
                        body = payload;
                    } else {
                        const url = new URL(request.url);
                        if (new Set(url.searchParams.keys()).size !== url.searchParams.size)
                            return error(400);
                    }
                    const view = yield* open({ request, body, params: context.params });
                    if (!isBoundOntology(view) || view.ir.id !== router.ontology) return error(403);
                    return yield* dispatch(view, spec, request, body, context);
                }),
        })),
    };
}

// Only an operation named at build time can be reached. Codec selection and
// field access use the caller's projected surface rather than the private IR.
const dispatch = (
    view: BoundOntology,
    spec: HttpEndpoint,
    request: Request,
    body: Uint8Array,
    context: IngressContext
): Result =>
    Effect.gen(function* () {
        const schemas = compileEffectSchemas(view.ir);
        const action = spec.actionType !== undefined;
        const name = action ? spec.actionType : spec.function;
        const params = action ? schemas.actionParameterSchemas : schemas.functionParameterSchemas;
        if (!Object.hasOwn(params, name)) return error(403);
        const fn = !action && view.ir.functions.find((f) => f.name === name);
        if (fn && (resolveType(view.ir, fn.returnType).kind === "stream") !== !!spec.stream)
            return error(409);
        const url = new URL(request.url);
        const payload = body.length ? yield* readJson(body) : undefined;
        const select = (field: HttpInput): unknown => {
            if (field === "url") return request.url;
            if ("path" in field) return context.params[field.path];
            if ("header" in field) return request.headers.get(field.header) ?? undefined;
            if ("query" in field) {
                const values = url.searchParams.getAll(field.query);
                if (values.length > 1) throw new TypeError();
                return values[0];
            }
            let data: unknown = payload;
            for (const part of field.body) {
                if (!data || typeof data !== "object" || !Object.hasOwn(data, part)) return undefined;
                data = (data as Record<string, unknown>)[part];
            }
            return data;
        };
        const value = yield* Effect.try({
            try: () =>
                spec.parameters
                    ? Object.fromEntries(
                          Object.entries(spec.parameters).flatMap(([name, field]) => {
                              const selected = select(field);
                              return selected === undefined ? [] : [[name, selected]];
                          })
                      )
                    : payload,
            catch: () => error(400),
        });
        const input = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.toEncoded(params[name]!)), {
            onExcessProperty: "error",
        })(value).pipe(Effect.mapError(() => error(400)));
        if (spec.stream) {
            const schema = schemas.functionReturnSchemas[name];
            if (!schema) return error(403);
            if (!view.backend.streamFunction) return error(501);
            const encode = Schema.encodeEffect(Schema.toCodecJson(Schema.toEncoded(schema)));
            const frames = view.backend.streamFunction(name, input).pipe(
                Stream.mapEffect((item) => encode(item)),
                Stream.map((item) => JSON.stringify(item))
            );
            if (spec.stream === "webSocket") {
                return context.upgrade((socket) =>
                    Stream.runForEach(frames, (frame) => socket.send(frame)).pipe(
                        Effect.mapError(
                            () =>
                                new BackendError({
                                    operation: "ingress",
                                    kind: "Unavailable",
                                    message: "Stream ended.",
                                    retryable: false,
                                })
                        )
                    )
                );
            }
            const encoder = new TextEncoder();
            const body = yield* frames.pipe(
                Stream.map((frame) => encoder.encode(frame + "\n")),
                Stream.toReadableStreamEffect({ strategy: { highWaterMark: 0 } })
            );
            return new Response(body, { headers: { ...headers, "Content-Type": "application/x-ndjson" } });
        }
        let result: unknown;
        if (action) {
            const source = spec.idempotencyKey ?? { header: "idempotency-key" };
            const key = yield* Effect.try({ try: () => select(source), catch: () => error(400) });
            if (
                typeof key !== "string" ||
                !key ||
                (source !== "url" && (!/^[!-~]{1,256}$/u.test(key) || key.includes(",")))
            )
                return error(400);
            // No raw callback URL, token or webhook payload survives in the receipt ID.
            const id = moduleFingerprint(["http", view.ir.id, url.pathname, name, key]);
            result = (yield* view.backend.applyAction({ name, id, parameters: input })).result;
        } else {
            result = yield* view.backend.executeFunction(name, input);
        }
        const results = action ? schemas.actionReturnSchemas : schemas.functionReturnSchemas;
        if (!Object.hasOwn(results, name)) return new Response(null, { status: 204, headers });
        const output = yield* Schema.encodeEffect(Schema.toCodecJson(Schema.toEncoded(results[name]!)))(
            result
        ).pipe(Effect.mapError(() => error(500)));
        return json(output);
    });

const installer = router(hostingOntology, {
    "/plan": { function: "plan" },
    "/deploy": { actionType: "deploy", idempotencyKey: { body: ["review"] } },
});

/** A conventional mount of the hosting ontology. The operator supplies a
 * published release digest. The request supplies the installation credential. */
export function installations(host: Pick<Host<Request>, "plan" | "deploy">): Mount {
    return mount(installer, ({ request }) => openHosting(host, request));
}
