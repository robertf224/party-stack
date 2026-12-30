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
export function operationEgress(actions: object | undefined): FunctionEgress {
    return Object.fromEntries(
        (Object.entries(actions ?? {}) as [string, unknown][]).flatMap(([name, handler]) =>
            handler &&
            typeof handler === "object" &&
            ("mode" in handler || ("kind" in handler && handler.kind === "operation")) &&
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
    for (const grants of Object.values(operationEgress(actions))) for (const name of grants) fixed.add(name);
    return fixed;
}

export const egressMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type EgressMethod = (typeof egressMethods)[number];

/** A package describes the destination and permitted operations. Credentials
 * stay with the authority that issues the handle. */
interface Credentials {
    /** Only the signer's own protected records can supply credentials. */
    readonly authorization?:
        | "provided"
        | {
              readonly actionType: string;
              readonly objectType: string;
              readonly property: string;
          };
}
export interface EgressBinding extends Credentials {
    readonly origin: string;
    readonly methods: readonly EgressMethod[];
    readonly pathPrefix: string;
    readonly webSocket?: true;
}
type Limits = {
    readonly methods?: readonly EgressMethod[];
    readonly pathPrefix?: string;
    readonly webSocket?: boolean;
};
export type EgressOptions = Limits & Credentials;
export interface EgressRequirement {
    readonly kind: "egress";
    readonly limits: Limits;
}

function permissions({ methods = ["GET"], pathPrefix = "/", webSocket }: Limits) {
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

/** A canonical HTTPS URL fixes the origin and optionally the path prefix.
 * Omit the URL to constrain a grant supplied later by the installer. */
export function egress(limits?: Limits): EgressRequirement;
export function egress(url: string, options?: EgressOptions): EgressBinding;
export function egress(
    endpoint: string | Limits = {},
    options: EgressOptions = {}
): EgressRequirement | EgressBinding {
    if (typeof endpoint !== "string") {
        if (
            arguments.length > 1 ||
            !endpoint ||
            typeof endpoint !== "object" ||
            Object.keys(endpoint).some((key) => !["methods", "pathPrefix", "webSocket"].includes(key))
        )
            throw new TypeError("Invalid egress requirement.");
        const checked = permissions(endpoint);
        const limits = {
            ...(endpoint.methods !== undefined && { methods: checked.methods }),
            ...(endpoint.pathPrefix !== undefined && { pathPrefix: checked.pathPrefix }),
            ...(endpoint.webSocket !== undefined && { webSocket: endpoint.webSocket }),
        };
        return Object.freeze({ kind: "egress", limits: Object.freeze(limits) });
    }
    const url = new URL(endpoint);
    if (
        url.protocol !== "https:" ||
        (endpoint !== url.origin && endpoint !== url.origin + url.pathname) ||
        ("origin" in options && options.origin !== url.origin)
    )
        throw new TypeError("Expected a canonical HTTPS destination.");
    const { authorization, pathPrefix = url.pathname } = options;
    if (!withinPrefix(url.pathname, pathPrefix))
        throw new TypeError("The path prefix exceeds the destination grant.");
    if (
        authorization !== undefined &&
        authorization !== "provided" &&
        (!authorization?.objectType?.trim() ||
            !authorization.property?.trim() ||
            !authorization.actionType?.trim())
    )
        throw new TypeError("An authorized request needs a complete signer.");
    return Object.freeze({
        origin: url.origin,
        ...(authorization !== undefined && {
            authorization:
                authorization === "provided"
                    ? authorization
                    : Object.freeze({
                          objectType: authorization.objectType,
                          property: authorization.property,
                          actionType: authorization.actionType,
                      }),
        }),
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

export function restrictEgress(input: EgressBinding, limits: Limits) {
    if (typeof input.origin !== "string") throw new TypeError("Missing egress origin.");
    const grant = egress(input.origin, input);
    const bound = egress(grant.origin, {
        ...grant,
        ...limits,
        webSocket: limits.webSocket ?? (Object.keys(limits).length === 0 && !!grant.webSocket),
    });
    if (
        !permitsEgress(grant, bound) ||
        JSON.stringify(bound.authorization) !== JSON.stringify(grant.authorization)
    )
        throw new TypeError("Required egress exceeds the supplied grant.");
    return bound;
}
