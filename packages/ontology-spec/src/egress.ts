import { immutableDefinition, type JavaScriptArtifact } from "./module.js";
import type { StateContext } from "./action.js";
import type { QueryDocument } from "./ir/index.js";

/** Compile only the concrete targets supplied to this code. An unfilled
 * requirement belongs on its enclosing module, where it can be narrowed. */
export function checkedGrants(input: Readonly<Record<string, EgressBinding>>) {
    const grants: Record<string, EgressBinding> = Object.create(null);
    for (const [name, grant] of Object.entries(input)) {
        if (!name.trim() || name !== name.trim() || !grant || typeof grant.origin !== "string")
            throw new TypeError("Expected a bound egress import.");
        grants[name] = egress(grant.origin, grant);
    }
    return grants;
}
/** Fixed destinations supplied in a handler's environment. A saved
 * connection instead grants access through a policy-visible property. */
export type FunctionEgress = Readonly<Record<string, readonly string[]>>;

export function declaredEgress(functions: Readonly<Record<string, { readonly egress?: readonly string[] }>>) {
    return Object.fromEntries(
        Object.entries(functions).flatMap(([name, fn]) =>
            fn.egress?.length ? [[name, fn.egress] as const] : []
        )
    );
}

/** Fixed access for nontransactional action implementations. */
export function actionEgress(actions: object | undefined): FunctionEgress {
    return Object.fromEntries(
        (Object.entries(actions ?? {}) as [string, unknown][]).flatMap(([name, handler]) =>
            handler &&
            typeof handler === "object" &&
            "mode" in handler &&
            "egress" in handler &&
            Array.isArray(handler.egress) &&
            handler.egress.length
                ? [[name, handler.egress]]
                : []
        )
    );
}
export function fixedEgress(uses: FunctionEgress | undefined, actions?: object) {
    const fixed = new Set<string>();
    for (const grants of Object.values(uses ?? {})) for (const name of grants) fixed.add(name);
    for (const grants of Object.values(actionEgress(actions))) for (const name of grants) fixed.add(name);
    return fixed;
}

export const egressMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type EgressMethod = (typeof egressMethods)[number];

/** A packaged outbound entry point, invoked directly by the issuing
 * transport. Only the content address travels in the release graph. */
export type EgressHandler = {
    readonly source?: { readonly objectType: string; readonly property: string };
    /** An installer can bind their own service identity to this implementation. */
    readonly runAs?: string | number;
    readonly additionalObjects?: QueryDocument;
    /** Other fixed capabilities available to this handler, e.g. token exchange. */
    readonly imports?: readonly string[];
} & (
    | { readonly run: (request: HttpExchange, context: StateContext) => unknown }
    | { readonly javascript: JavaScriptArtifact; readonly export: string }
    | { readonly artifact: string; readonly export: string }
);
export interface EgressBinding {
    readonly handler?: EgressHandler;
    /** Additional headers the issuer may send to this approved destination.
     * Downstream callers cannot supply any of these headers to a handler. */
    readonly requestHeaders?: readonly string[];
    readonly origin: string;
    readonly methods: readonly EgressMethod[];
    readonly pathPrefix: string;
    readonly webSocket?: true;
}
export type EgressLimits = {
    readonly methods?: readonly EgressMethod[];
    readonly pathPrefix?: string;
    readonly webSocket?: boolean;
};
export type EgressOptions = EgressLimits & Pick<EgressBinding, "requestHeaders" | "handler">;
export interface EgressRequirement {
    readonly ir: Extract<import("./ir/index.js").TypeDef, { kind: "egressReference" }>;
    readonly limits: EgressLimits;
}

function permissions({ methods = ["GET"], pathPrefix = "/", webSocket }: EgressLimits) {
    if (webSocket !== undefined && typeof webSocket !== "boolean")
        throw new TypeError("Expected a boolean WebSocket grant.");
    if (
        !Array.isArray(methods) ||
        (!methods.length && !webSocket) ||
        methods.some((method) => !egressMethods.includes(method)) ||
        new Set(methods).size !== methods.length
    )
        throw new TypeError("Expected distinct HTTP methods.");
    if (
        typeof pathPrefix !== "string" ||
        !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(pathPrefix) ||
        pathPrefix.split("/").some((p) => p === "." || p === "..")
    )
        throw new TypeError("Expected an absolute path prefix without dot segments.");
    return {
        methods: Object.freeze([...methods].sort()),
        pathPrefix,
        ...(webSocket && { webSocket: true as const }),
    };
}

/** Limits can narrow a supplied destination, never grant one. Keep omitted
 * fields absent so an unconstrained import uses the supplier's full grant. */
export function checkedEgressLimits(input: EgressLimits): EgressLimits {
    if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => !["methods", "pathPrefix", "webSocket"].includes(key))
    )
        throw new TypeError("Invalid egress requirement.");
    const checked = permissions(input);
    return Object.freeze({
        ...(input.methods !== undefined && { methods: checked.methods }),
        ...(input.pathPrefix !== undefined && { pathPrefix: checked.pathPrefix }),
        ...(input.webSocket !== undefined && { webSocket: input.webSocket }),
    });
}

function checkedHandler(handler: EgressHandler): EgressHandler {
    const named = (value: string) => typeof value === "string" && !!value.trim() && value.trim() === value;
    if (
        !handler ||
        typeof handler !== "object" ||
        ["run", "javascript", "artifact"].filter((key) => Object.hasOwn(handler, key)).length !== 1 ||
        ("run" in handler
            ? typeof handler.run !== "function" || "export" in handler
            : !named(handler.export)) ||
        ("artifact" in handler && !named(handler.artifact)) ||
        ("javascript" in handler && !handler.javascript) ||
        (handler.imports &&
            (!Array.isArray(handler.imports) ||
                handler.imports.some((k) => !named(k)) ||
                new Set(handler.imports).size !== handler.imports.length)) ||
        (handler.additionalObjects && handler.runAs === undefined) ||
        Object.keys(handler).some(
            (key) =>
                ![
                    "run",
                    "javascript",
                    "artifact",
                    "export",
                    "source",
                    "runAs",
                    "additionalObjects",
                    "imports",
                ].includes(key)
        )
    )
        throw new TypeError("Expected a packaged egress handler.");
    const { source } = handler;
    if (
        source !== undefined &&
        (!source ||
            !named(source.objectType) ||
            !named(source.property) ||
            Object.keys(source).some((key) => key !== "objectType" && key !== "property"))
    )
        throw new TypeError("Expected an egress handler source.");
    return immutableDefinition(handler);
}

/** Bind a concrete HTTPS destination. A handler can sign requests or
 * WebSocket upgrades within the issuer's grant. */
export function egress(endpoint: string, options: EgressOptions = {}): EgressBinding {
    const url = new URL(endpoint);
    if (
        url.protocol !== "https:" ||
        (endpoint !== url.origin && endpoint !== url.origin + url.pathname) ||
        ("origin" in options && options.origin !== url.origin)
    )
        throw new TypeError("Expected a canonical HTTPS destination.");
    const { pathPrefix = url.pathname } = options;
    if (!withinPrefix(url.pathname, pathPrefix))
        throw new TypeError("The path prefix exceeds the destination grant.");
    if ("authorization" in options) throw new TypeError("Bind an HTTP handler with the handler option.");
    const { requestHeaders, handler } = options;
    if (
        requestHeaders !== undefined &&
        (!Array.isArray(requestHeaders) ||
            requestHeaders.some(
                (name) => typeof name !== "string" || !/^(?:authorization|x-[a-z0-9_-]+|api-key)$/.test(name)
            ))
    )
        throw new TypeError("Expected explicit lowercase application request headers.");
    return Object.freeze({
        origin: url.origin,
        ...(requestHeaders?.length && { requestHeaders: Object.freeze([...new Set(requestHeaders)].sort()) }),
        ...(handler !== undefined && { handler: checkedHandler(handler) }),
        ...permissions({ ...options, pathPrefix }),
    });
}

function withinPrefix(prefix: string, path: string) {
    return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");
}

/** Containment uses complete path segments, including at the platform boundary. */
export function permitsEgress(grant: EgressBinding, request: EgressBinding) {
    return (
        request.origin === grant.origin &&
        request.methods.every((m) => grant.methods.includes(m)) &&
        (!request.webSocket || !!grant.webSocket) &&
        withinPrefix(grant.pathPrefix, request.pathPrefix)
    );
}

export function restrictEgress(input: EgressBinding, restrictions: EgressLimits) {
    const limits = checkedEgressLimits(restrictions);
    if (typeof input.origin !== "string") throw new TypeError("Missing egress origin.");
    const grant = egress(input.origin, input);
    const bound = egress(grant.origin, {
        ...grant,
        ...limits,
        webSocket: limits.webSocket ?? (Object.keys(limits).length === 0 && !!grant.webSocket),
    });
    if (!permitsEgress(grant, bound) || JSON.stringify(bound.handler) !== JSON.stringify(grant.handler))
        throw new TypeError("Required egress exceeds the supplied grant.");
    return bound;
}

/** Metadata crosses the isolate boundary. Request and response body streams
 * remain on the transport. Only the response from the last forward is returned. */
export interface HttpRequest {
    readonly slot: string;
    /** The approval associated with the source property. Fixed imports have none. */
    readonly grant?: string;
    readonly source?: {
        readonly objectType: string;
        readonly property: string;
        readonly primaryKey: string | number;
    };
    readonly path: string;
    readonly method: EgressMethod;
    readonly headers: Readonly<Record<string, string>>;
}
export interface HttpForward {
    readonly path?: string;
    readonly headers?: Readonly<Record<string, string>>;
}
export interface HttpUpgrade extends HttpForward {
    readonly protocols?: readonly string[];
    /** Optional handler-owned marker. Its presence requests a check before use. */
    readonly state?: string;
}
export type HttpEvent = HttpRequest &
    ({ readonly kind: "fetch" | "webSocket" } | { readonly kind: "check"; readonly state: string });
export type HttpExchange = HttpRequest &
    (
        | {
              readonly kind: "fetch";
              forward(
                  options?: HttpForward
              ): Promise<{ status: number; headers: Readonly<Record<string, string>> }>;
          }
        | { readonly kind: "webSocket"; upgrade(options?: HttpUpgrade): Promise<void> }
        | { readonly kind: "check"; readonly state: string }
    );
