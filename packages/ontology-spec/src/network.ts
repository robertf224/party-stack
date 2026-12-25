/** A network requirement in a module has no authority until provisioned.
 * Its wire contract is stable across changes of destination and credentials. */
export const networkContract = "network:fetch:1";
export interface NetworkAccess {
    readonly kind: "network";
}
export const networkAccess = (): NetworkAccess => Object.freeze({ kind: "network" });

export const networkMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type NetworkMethod = (typeof networkMethods)[number];

/** Serializable restrictions at the binding site. The named provider owns
 * the HTTPS origin, identity and transport. No credentials enter the graph. */
export interface RestrictedNetwork {
    readonly network: string;
    readonly methods: readonly NetworkMethod[];
    readonly pathPrefix: string;
}

export function restrictedNetwork(
    network: string,
    options: { readonly methods?: readonly NetworkMethod[]; readonly pathPrefix?: string } = {}
): RestrictedNetwork {
    const { methods = ["GET"], pathPrefix = "/" } = options;
    if (!network || network !== network.trim()) throw new TypeError("Expected a network binding name.");
    if (
        !methods.length ||
        methods.some((method) => !networkMethods.includes(method)) ||
        new Set(methods).size !== methods.length
    )
        throw new TypeError("Expected distinct HTTP methods.");
    // Restrict complete path segments. A path under /api cannot select /api-private.
    if (
        !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(pathPrefix) ||
        pathPrefix.split("/").some((p) => p === "." || p === "..")
    )
        throw new TypeError("Expected an absolute path prefix without dot segments.");
    return Object.freeze({ network, methods: Object.freeze([...methods].sort()), pathPrefix });
}
