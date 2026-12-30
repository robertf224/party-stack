/** Compile only the concrete targets supplied to this code. An unfilled
 * requirement belongs on its enclosing module, where it can be narrowed. */
export function checkedGrants(input: Readonly<Record<string, EgressBinding>>) {
    const grants: Record<string, EgressBinding> = Object.create(null);
    for (const [name, grant] of Object.entries(input)) {
        if (!name.trim() || name !== name.trim() || !grant || typeof grant.destination !== "string")
            throw new TypeError("Expected a bound egress import.");
        grants[name] = egress(grant.destination, grant);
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

/** Serializable restrictions at the binding site. The platform approves
 * the origin and supplies transport. No credentials enter the graph. */
interface Credentials {
    /** A signed request can only be sent to the exact HTTPS origin reviewed
     * with the release. Caller-supplied Authorization is off by default. */
    readonly origin?: string;
    readonly authorization?:
        | "provided"
        | {
              readonly actionType: string;
              readonly objectType: string;
              readonly property: string;
          };
}
export interface EgressBinding extends Credentials {
    readonly destination: string;
    readonly methods: readonly EgressMethod[];
    readonly pathPrefix: string;
    readonly webSocket?: true;
}

export interface EgressOptions extends Credentials {
    readonly methods?: readonly EgressMethod[];
    readonly pathPrefix?: string;
    readonly webSocket?: boolean;
}
export interface EgressRequirement {
    readonly kind: "egress";
    readonly limits: EgressOptions;
}

/** A canonical HTTPS URL names an origin and, optionally, a path grant.
 * A logical name selects an explicitly registered driver. A declaration
 * without a destination only specifies limits on what the installer grants. */
export function egress(limits?: EgressOptions): EgressRequirement;
export function egress(destination: string, options?: EgressOptions): EgressBinding;
export function egress(
    destination: string | EgressOptions = {},
    options: EgressOptions = {}
): EgressRequirement | EgressBinding {
    if (typeof destination !== "string") {
        if (
            arguments.length > 1 ||
            !destination ||
            typeof destination !== "object" ||
            Object.keys(destination).some((key) => !["methods", "pathPrefix", "webSocket"].includes(key)) ||
            (destination.webSocket !== undefined && typeof destination.webSocket !== "boolean")
        )
            throw new TypeError("Invalid egress requirement.");
        const checked = egress("requirement", destination);
        const limits = {
            ...(destination.methods !== undefined && { methods: checked.methods }),
            ...(destination.pathPrefix !== undefined && { pathPrefix: checked.pathPrefix }),
            ...(destination.webSocket !== undefined && { webSocket: destination.webSocket }),
        };
        return Object.freeze({ kind: "egress", limits: Object.freeze(limits) });
    }
    const { authorization, methods = ["GET"] } = options;
    let { origin, pathPrefix = "/" } = options;
    if (destination.includes("://") || /^https?:/i.test(destination)) {
        const url = new URL(destination);
        if (
            url.protocol !== "https:" ||
            (destination !== url.origin && destination !== url.origin + url.pathname) ||
            (origin !== undefined && origin !== url.origin)
        )
            throw new TypeError("Expected a canonical HTTPS destination.");
        if (options.pathPrefix === undefined) pathPrefix = url.pathname;
        else if (!withinPrefix(url.pathname, pathPrefix))
            throw new TypeError("The path exceeds the destination grant.");
        origin = destination = url.origin;
    }
    if (origin !== undefined) {
        const url = new URL(origin);
        if (url.protocol !== "https:" || url.origin !== origin)
            throw new TypeError("Expected an exact HTTPS origin.");
    }
    if (
        authorization !== undefined &&
        (!origin ||
            (authorization !== "provided" &&
                (!authorization?.objectType?.trim() ||
                    !authorization.property?.trim() ||
                    !authorization.actionType?.trim())))
    )
        throw new TypeError("An authorized request needs a pinned origin and a complete signer.");
    if (!destination || destination !== destination.trim())
        throw new TypeError("Expected an egress binding name.");
    if (
        (!methods.length && !options.webSocket) ||
        methods.some((method) => !egressMethods.includes(method)) ||
        new Set(methods).size !== methods.length
    )
        throw new TypeError("Expected distinct HTTP methods.");
    // Restrict complete path segments. A path under /api cannot select /api-private.
    if (
        !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(pathPrefix) ||
        pathPrefix.split("/").some((p) => p === "." || p === "..")
    )
        throw new TypeError("Expected an absolute path prefix without dot segments.");
    return Object.freeze({
        destination,
        ...(origin !== undefined && { origin }),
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
        methods: Object.freeze([...methods].sort()),
        pathPrefix,
        ...(options.webSocket && { webSocket: true as const }),
    });
}

function withinPrefix(prefix: string, path: string) {
    return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/");
}

/** Narrow by whole path segments. A provider granting /a/b cannot discharge
 * a requirement for /a or /a/beta. Do not widen unspecified permissions. */
export function restrictEgress(input: EgressBinding, limits: EgressOptions) {
    if (typeof input.destination !== "string") throw new TypeError("Missing egress destination.");
    const grant = egress(input.destination, input);
    // Asking for HTTP operations alone never opts a handler into sockets.
    const bound = egress(grant.destination, {
        ...grant,
        ...limits,
        webSocket: limits.webSocket ?? (Object.keys(limits).length === 0 && !!grant.webSocket),
    });
    const prefix = grant.pathPrefix;
    if (
        bound.origin !== grant.origin ||
        JSON.stringify(bound.authorization) !== JSON.stringify(grant.authorization) ||
        bound.methods.some((m) => !grant.methods.includes(m)) ||
        (bound.webSocket && !grant.webSocket) ||
        !withinPrefix(prefix, bound.pathPrefix)
    )
        throw new TypeError("Required egress exceeds the supplied grant.");
    return bound;
}
