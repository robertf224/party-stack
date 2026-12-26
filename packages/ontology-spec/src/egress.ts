/** A fixed import, or permission to open one public handle property.
 * Without "from", the property belongs to the handler's own ontology.
 * A nested issuer is named by its public ontology ID, never by a route. */
export type EgressUse = string | EgressProperty;
export interface EgressProperty {
    readonly from?: string;
    readonly ontology?: string;
    readonly objectType: string;
    readonly property: string;
}
export type FunctionEgress = Readonly<Record<string, readonly EgressUse[]>>;

export function declaredEgress(
    functions: Readonly<Record<string, { readonly egress?: readonly EgressUse[] }>>
) {
    return Object.fromEntries(
        Object.entries(functions).flatMap(([name, fn]) =>
            fn.egress?.length ? [[name, fn.egress] as const] : []
        )
    );
}

export function fixedEgress(uses: FunctionEgress | undefined) {
    const fixed = new Set<string>();
    for (const grants of Object.values(uses ?? {}))
        for (const use of grants) if (typeof use === "string") fixed.add(use);
    return fixed;
}

export const egressMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type EgressMethod = (typeof egressMethods)[number];

/** Serializable restrictions at the binding site. The named provider owns
 * the HTTPS origin, identity and transport. No credentials enter the graph. */
export interface EgressBinding {
    readonly destination: string;
    readonly methods: readonly EgressMethod[];
    readonly pathPrefix: string;
    readonly webSocket?: true;
}

export function egress(
    destination: string,
    options: {
        readonly methods?: readonly EgressMethod[];
        readonly pathPrefix?: string;
        readonly webSocket?: boolean;
    } = {}
): EgressBinding {
    const { methods = ["GET"], pathPrefix = "/" } = options;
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
        methods: Object.freeze([...methods].sort()),
        pathPrefix,
        ...(options.webSocket && { webSocket: true as const }),
    });
}
