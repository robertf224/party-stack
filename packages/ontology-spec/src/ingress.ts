import { boundary, permits, type HttpBoundary, type HttpLimits } from "./httpBoundary.js";

/** Countries come from trusted listener metadata. An unlocated request
 * cannot enter a route restricted to particular countries. */
export type IngressLimits = HttpLimits & { readonly countries?: readonly string[] };
export interface IngressReference extends HttpBoundary {
    readonly ingress: true;
    readonly countries?: readonly string[];
}
export interface IngressAuthority extends IngressReference {
    readonly delegation: true;
}

export function permitsIngress(grant: IngressReference, request: IngressReference) {
    return (
        grant.ingress === true &&
        request.ingress === true &&
        permits(grant, request) &&
        (!grant.countries || !!request.countries?.every((c) => grant.countries!.includes(c)))
    );
}

function validateLimits(limits: IngressLimits) {
    if (
        !limits ||
        typeof limits !== "object" ||
        Object.keys(limits).some(
            (k) =>
                !["methods", "pathPrefix", "countries", "webSocket"].includes(k) ||
                limits[k as keyof IngressLimits] === null
        )
    )
        throw new TypeError("Invalid ingress restrictions.");
}

function issue(endpoint: string, limits: IngressLimits) {
    validateLimits(limits);
    const { countries } = limits;
    if (
        countries !== undefined &&
        (!Array.isArray(countries) ||
            !countries.length ||
            countries.some((c) => typeof c !== "string" || !/^[A-Z]{2}$/.test(c)) ||
            new Set(countries).size !== countries.length)
    )
        throw new TypeError("Expected distinct two-letter country codes.");
    return Object.freeze({
        ingress: true as const,
        ...boundary(endpoint, limits, true),
        ...(countries && { countries: Object.freeze([...countries].sort()) }),
    });
}

/** Capture the operator's decision on the listener. A module can describe
 * a narrower grant, but only the listener can make it reachable. */
export function ingressAuthority(
    endpoint: string | IngressAuthority,
    limits: IngressLimits = {}
): IngressAuthority {
    const grant = typeof endpoint === "string" ? issue(endpoint, limits) : ingress(endpoint, limits);
    return Object.freeze({ ...grant, delegation: true });
}

/** Pass a mount permission to a module without passing on the ability to
 * grant permissions to others. All restrictions are checked at the mount. */
export function ingress(authority: IngressAuthority, limits: IngressLimits = {}): IngressReference {
    if (!authority || authority.ingress !== true || authority.delegation !== true)
        throw new TypeError("Only an ingress authority can issue a listener grant.");
    validateLimits(limits);
    const child = issue(authority.origin, {
        methods: limits.methods ?? authority.methods,
        pathPrefix: limits.pathPrefix ?? authority.pathPrefix,
        webSocket: limits.webSocket ?? authority.webSocket,
        countries: limits.countries ?? authority.countries,
    });
    if (!permitsIngress(authority, child)) throw new TypeError("Delegation exceeds its parent authority.");
    return child;
}

/** Validate and detach a module input or a resolved publication. A use
 * reference deliberately drops the right to delegate at the module boundary. */
export function checkedIngress(input: unknown, delegate: true): IngressAuthority;
export function checkedIngress(input: unknown, delegate?: false): IngressReference;
export function checkedIngress(input: unknown, delegate = false) {
    if (!input || typeof input !== "object") throw new TypeError("Expected an ingress reference.");
    const value = { ...input } as Partial<IngressAuthority>;
    if (
        value.ingress !== true ||
        !value.origin ||
        !value.pathPrefix ||
        !Array.isArray(value.methods) ||
        (value.delegation !== undefined && value.delegation !== true) ||
        Object.keys(value).some(
            (k) =>
                ![
                    "origin",
                    "pathPrefix",
                    "methods",
                    "webSocket",
                    "countries",
                    "ingress",
                    "delegation",
                ].includes(k)
        )
    )
        throw new TypeError("Expected an ingress reference.");
    if (delegate && !value.delegation) throw new TypeError("Expected an ingress authority.");
    const { methods, pathPrefix, countries, webSocket } = value;
    const limits = {
        methods,
        pathPrefix,
        ...(countries !== undefined && { countries }),
        ...(webSocket !== undefined && { webSocket }),
    };
    const issued = issue(value.origin, limits);
    if (issued.origin !== value.origin) throw new TypeError("Expected an ingress origin.");
    return delegate ? Object.freeze({ ...issued, delegation: true as const }) : issued;
}
