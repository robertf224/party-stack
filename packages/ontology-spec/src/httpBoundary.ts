export const httpMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof httpMethods)[number];

export interface HttpBoundary {
    readonly origin: string;
    readonly methods: readonly HttpMethod[];
    readonly pathPrefix: string;
    readonly webSocket?: true;
}
export type HttpLimits = {
    readonly methods?: readonly HttpMethod[];
    readonly pathPrefix?: string;
    readonly webSocket?: boolean;
};
function permissions({ methods = ["GET"], pathPrefix = "/", webSocket }: HttpLimits) {
    if (webSocket !== undefined && typeof webSocket !== "boolean")
        throw new TypeError("Expected a boolean WebSocket grant.");
    if (
        !Array.isArray(methods) ||
        (!methods.length && !webSocket) ||
        methods.some((method) => !httpMethods.includes(method)) ||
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

export function boundary(endpoint: string, options: HttpLimits, local = false): HttpBoundary {
    const url = new URL(endpoint);
    const loopback =
        local && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
        (url.protocol !== "https:" && !loopback) ||
        (endpoint !== url.origin && endpoint !== url.origin + url.pathname) ||
        ("origin" in options && options.origin !== url.origin)
    )
        throw new TypeError("Expected a canonical HTTPS destination.");
    const { pathPrefix = url.pathname } = options;
    if (!withinPrefix(url.pathname, pathPrefix))
        throw new TypeError("The path prefix exceeds the destination grant.");
    return Object.freeze({ origin: url.origin, ...permissions({ ...options, pathPrefix }) });
}

function withinPrefix(prefix: string, path: string) {
    return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");
}

/** Containment uses complete path segments, including at the platform boundary. */
export function permits(grant: HttpBoundary, request: HttpBoundary) {
    return (
        request.origin === grant.origin &&
        request.methods.every((m) => grant.methods.includes(m)) &&
        (!request.webSocket || !!grant.webSocket) &&
        withinPrefix(grant.pathPrefix, request.pathPrefix)
    );
}
