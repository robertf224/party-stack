import { type HttpMethod, type HttpBoundary, type HttpLimits, boundary, permits } from "./httpBoundary.js";
import { immutableDefinition, type JavaScriptArtifact } from "./module.js";
import type { StateContext } from "./action.js";
import type { QueryDocument } from "./ir/index.js";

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

export { httpMethods, type HttpMethod } from "./httpBoundary.js";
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
export interface EgressBinding extends HttpBoundary {
    readonly handler?: EgressHandler;
    /** Additional headers the issuer may send to this approved destination.
     * Downstream callers cannot supply any of these headers to a handler. */
    readonly requestHeaders?: readonly string[];
    readonly ingress?: never;
}
export type EgressLimits = HttpLimits;
export type EgressOptions = EgressLimits & Pick<EgressBinding, "requestHeaders" | "handler">;
export interface EgressRequirement {
    readonly ir: Extract<import("./ir/index.js").TypeDef, { kind: "egressReference" }>;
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
    if ("ingress" in options) throw new TypeError("An ingress binding cannot grant egress.");
    const grant = boundary(endpoint, options);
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
        ...grant,
        ...(requestHeaders?.length && { requestHeaders: Object.freeze([...new Set(requestHeaders)].sort()) }),
        ...(handler !== undefined && { handler: checkedHandler(handler) }),
    });
}

export const permitsEgress = (grant: EgressBinding, request: EgressBinding) => permits(grant, request);

/** Only deployments with an explicit issuer can produce stored grants.
 * This is an installation input. A handle obtained from a query has no
 * authority to mint another handle. */
export type EgressAuthority = EgressBinding & { readonly delegation: true };
export function egressAuthority(endpoint: string, options?: EgressOptions): EgressAuthority;
export function egressAuthority(parent: EgressAuthority, limits?: EgressLimits): EgressAuthority;
export function egressAuthority(
    endpoint: string | EgressAuthority,
    options: EgressOptions = {}
): EgressAuthority {
    if (typeof endpoint === "string")
        return Object.freeze({ ...egress(endpoint, options), delegation: true });
    if (
        !endpoint ||
        endpoint.delegation !== true ||
        Object.keys(options).some((key) => key !== "methods" && key !== "pathPrefix" && key !== "webSocket")
    )
        throw new TypeError("Only a network authority can delegate a smaller scope.");
    const narrowed = egress(endpoint.origin, {
        ...endpoint,
        methods: options.methods ?? endpoint.methods,
        pathPrefix: options.pathPrefix ?? endpoint.pathPrefix,
        webSocket: options.webSocket ?? endpoint.webSocket,
    });
    if (!permitsEgress(endpoint, narrowed)) throw new TypeError("Delegation exceeds its parent authority.");
    return Object.freeze({ ...narrowed, delegation: true });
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
    readonly method: HttpMethod;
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
