import type { EgressRequest, EgressBinding } from "@party-stack/ontology-spec";

const invalid = () => new TypeError("This request exceeds the egress grant.");
const requestHeaders = new Set(["accept", "content-type", "if-match", "if-none-match", "range"]);
const responseHeaders = [
    "content-type",
    "content-length",
    "content-range",
    "etag",
    "last-modified",
    "retry-after",
];
export function checkEgressPath(prefix: string, path: string) {
    // The application supplies an absolute path, never a URL. Admit a small
    // portable path alphabet. Keep escapes and user data in the query string.
    const route = typeof path === "string" && path.split("?", 1)[0];
    if (
        !route ||
        !/^\/[A-Za-z0-9._@~:/-]*$/.test(route) ||
        route.includes("//") ||
        route.split("/").some((p) => p === "." || p === "..") ||
        /[\s#\\]/.test(path) ||
        (route !== prefix && !route.startsWith(prefix.endsWith("/") ? prefix : prefix + "/"))
    )
        throw invalid();
    return route;
}

export function egressUrl(origin: string, edge: Pick<EgressBinding, "pathPrefix">, path: string) {
    const route = checkEgressPath(edge.pathPrefix, path);
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname !== route) throw invalid();
    return url;
}

export function egressRequest(
    origin: string,
    edge: EgressBinding,
    signal: AbortSignal,
    path: string,
    init?: EgressRequest
) {
    const method = init?.method ?? "GET";
    if (!edge.methods.includes(method)) throw invalid();
    const url = egressUrl(origin, edge, path);
    const headers = new Headers(init?.headers);
    headers.forEach((_, key) => {
        if (!requestHeaders.has(key) && !(edge.requestHeaders?.includes(key) && !edge.handler))
            throw invalid();
    });
    return new Request(url, {
        method,
        headers,
        body: init?.body,
        // Node requires an explicit duplex mode for a streamed request body.
        ...(init?.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        credentials: "omit",
        // Manual also works on older Workers compatibility dates. The response
        // guard below rejects redirects without contacting a second origin.
        redirect: "manual",
        cache: "no-store",
    });
}

export function egressResponse(value: Response): Response | undefined {
    if (
        value.redirected ||
        value.type === "opaqueredirect" ||
        value.status < 200 ||
        (value.status >= 300 && value.status < 400 && value.status !== 304)
    ) {
        return undefined;
    }
    const headers = new Headers();
    for (const key of responseHeaders) {
        const header = value.headers.get(key);
        if (header !== null) headers.set(key, header);
    }
    return new Response(value.body, { status: value.status, headers });
}
