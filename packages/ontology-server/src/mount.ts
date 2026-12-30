import { backendErrorStatus, type BackendError } from "@party-stack/ontology-backend";
import { isBoundOntology } from "@party-stack/ontology-host/projection";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Effect, Schema, type Scope } from "effect";
import type { BoundOntology, Host } from "@party-stack/ontology-host";
import type { HttpInput, HttpEndpoint, HttpRouter } from "@party-stack/ontology-spec";

const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
};
const error = (status: number) => new Response(null, { status, headers });
const json = (value: unknown) => Response.json(value, { headers });
const respond = (e: BackendError) => error(backendErrorStatus(e));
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

type Result = Effect.Effect<Response, Response | BackendError, Scope.Scope>;
interface Route {
    readonly method: NonNullable<HttpEndpoint["method"]>;
    readonly path: string;
    readonly run: (request: Request, body: Uint8Array) => Result;
}
export interface Mount {
    readonly endpoints: readonly Route[];
}
const isMount = (entry: Mount | Site): entry is Mount =>
    Object.hasOwn(entry, "endpoints") && Array.isArray(entry.endpoints);
interface Site {
    readonly [prefix: string]: Mount | Site;
}
export interface IngressRequest {
    /** Metadata only. The exact original body is supplied separately for verification. */
    readonly request: Request;
    readonly body: Uint8Array;
}
type Admit = (input: IngressRequest) => Effect.Effect<BoundOntology, BackendError, Scope.Scope>;

/** Each request gets its own authenticated view. Endpoint descriptions contain
 * no session, host name, credentials or backend pointers. */
export function mount(router: HttpRouter, open: Admit): Mount {
    const routes = Object.entries(router.routes);
    return {
        endpoints: routes.map(([path, spec]) => ({
            path,
            method: spec.method ?? "POST",
            run: (request, body) =>
                Effect.gen(function* () {
                    const view = yield* open({ request, body });
                    if (!isBoundOntology(view) || view.ir.id !== router.ontology) return error(403);
                    return yield* dispatch(view, spec, request, body);
                }),
        })),
    };
}

// Only an operation named at build time can be reached. Codec selection and
// field access use the caller's projected surface rather than the private IR.
const dispatch = (view: BoundOntology, spec: HttpEndpoint, request: Request, body: Uint8Array): Result =>
    Effect.gen(function* () {
        const schemas = compileEffectSchemas(view.ir);
        const action = spec.actionType !== undefined;
        const name = action ? spec.actionType : spec.function;
        const params = action ? schemas.actionParameterSchemas : schemas.functionParameterSchemas;
        if (!Object.hasOwn(params, name)) return error(403);
        const fn = !action && view.ir.functions.find((f) => f.name === name);
        if (fn && resolveType(view.ir, fn.returnType).kind === "stream") return error(409);
        const url = new URL(request.url);
        const payload = body.length ? yield* readJson(body) : undefined;
        const select = (field: HttpInput): unknown => {
            if (field === "url") return request.url;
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

const installInput = Schema.Struct({
    name: Schema.NonEmptyString,
    release: Schema.NonEmptyString,
    review: Schema.optional(Schema.NonEmptyString),
    for: Schema.optionalKey(
        Schema.Struct({
            deployment: Schema.NonEmptyString,
            ontology: Schema.NonEmptyString,
        })
    ),
});
/** Publish through the artifact channel. HTTP can only review and install
 * an existing content address. Credentials come from the incoming request,
 * never an installer ID or a caller-supplied plan. */
export function installations(host: Pick<Host<Request>, "plan" | "deploy">): Mount {
    const route = (operation: "plan" | "deploy"): Route => ({
        path: "/" + operation,
        method: "POST",
        run: (request, body) =>
            Effect.gen(function* () {
                const data = yield* readJson(body);
                const {
                    name,
                    release,
                    review,
                    for: target,
                } = yield* Schema.decodeUnknownEffect(installInput, {
                    onExcessProperty: "error",
                })(data).pipe(Effect.mapError(() => error(400)));
                if (operation === "plan" ? review !== undefined : review === undefined) return error(400);
                const options = { credential: request, ...(target && { for: target }) };
                const plan = yield* host.plan(name, release, options);
                const digest = moduleFingerprint(plan);
                if (operation === "plan") return json({ plan, review: digest });
                // Repeat planning under the live credential. Detect changes to
                // the reviewer, generation or provider pins across host restarts.
                if (digest !== review) return error(409);
                return json(yield* host.deploy(plan, options));
            }),
    });
    return { endpoints: [route("plan"), route("deploy")] };
}

/** Only explicit mounts are public. Subtrees can be composed and mounted
 * repeatedly without changing the underlying modules. */
export function serve(origin: string, site: Site) {
    const base = new URL(origin);
    if (base.origin !== origin || !["https:", "http:"].includes(base.protocol))
        throw new TypeError("Expected a public origin.");
    const paths = new Map<string, Route>();
    const visit = (entries: Site, prefix: string) => {
        for (const [key, subtree] of Object.entries(entries)) {
            if (!/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/u.test(key))
                throw new TypeError("Invalid mount path.");
            const root = prefix + (key === "/" ? "" : key);
            if (isMount(subtree)) {
                for (const endpoint of subtree.endpoints) {
                    const path = root + (endpoint.path === "/" ? "" : endpoint.path) || "/";
                    if (paths.has(path)) throw new TypeError("Duplicate HTTP endpoint " + path + ".");
                    paths.set(path, endpoint);
                }
            } else visit(subtree, root);
        }
    };
    visit(site, "");
    return (request: Request) =>
        Effect.scoped(
            Effect.gen(function* () {
                const url = new URL(request.url);
                if (url.origin !== origin || url.hash || url.username || url.password) return error(400);
                const route = paths.get(url.pathname);
                if (!route) return error(404);
                if (route.method !== request.method) return error(405);
                let bytes: Uint8Array = new Uint8Array();
                if (route.method !== "GET") {
                    const source = request.headers.get("origin");
                    if (source !== null && source !== origin) return error(403);
                    if (!/^application\/json(?:\s*;|$)/iu.test(request.headers.get("content-type") ?? ""))
                        return error(415);
                    const payload = yield* bodyOf(request);
                    if (!payload) return error(413);
                    bytes = payload;
                } else {
                    if (
                        request.url.length > 16384 ||
                        new Set(url.searchParams.keys()).size !== url.searchParams.size
                    )
                        return error(400);
                }
                return yield* route.run(request, bytes);
            }).pipe(Effect.catch((e) => Effect.succeed(e instanceof Response ? e : respond(e))))
        );
}
