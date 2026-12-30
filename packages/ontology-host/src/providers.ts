import { egress } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { failure } from "./deployments.js";
import { egressCatalog, type EgressProvider } from "./egress.js";
import type { BackendAdapter } from "./binding.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
import type { PlatformEgress } from "@party-stack/runtime";

type Action = NonNullable<FunctionResolvers["externalActions"]>[string];
type Handler = NonNullable<FunctionResolvers["externalFunctions"]>[string];
type Outbound = EgressProvider;

/** One immutable roster of the target's trusted drivers. Only the public
 * binding (never its driver or credentials) belongs in a release. */
export const adapterProvider = (name: string, driver: BackendAdapter) =>
    ({ kind: "adapter", name, driver }) as const;
export const actionProvider = (name: string, driver: Action) => ({ kind: "action", name, driver }) as const;
export const functionProvider = (name: string, driver: Handler) =>
    ({ kind: "function", name, driver }) as const;

export function egressProvider(name: string, driver: Outbound) {
    const webSocket = !!driver.createWebSocket;
    const binding = egress(name, { ...driver.limits, webSocket });
    return { kind: "egress", name, driver, binding } as const;
}
export type HostProvider = ReturnType<
    typeof adapterProvider | typeof actionProvider | typeof functionProvider | typeof egressProvider
>;

export function indexProviders(providers: readonly HostProvider[] = [], network?: PlatformEgress) {
    const adapters = new Map<string, BackendAdapter>();
    const outbound: Record<string, Outbound> = Object.create(null);
    const externalActions: Record<string, Action> = Object.create(null);
    const externalFunctions: Record<string, Handler> = Object.create(null);
    const seen = new Set<string>();
    if (network) {
        if (network.fetch !== undefined && (typeof network.fetch !== "function" || !network.version?.trim()))
            throw new TypeError("A custom network transport requires a version.");
        const send = network.fetch ?? ((request: Request) => globalThis.fetch(request));
        for (const origin of network.origins) {
            if (seen.has("egress:" + origin)) throw new TypeError("Duplicate HTTPS origin.");
            seen.add("egress:" + origin);
            outbound[origin] = {
                origin,
                version: network.version ?? "https/1",
                fetch: (request) =>
                    Effect.tryPromise({
                        try: () => send(request),
                        catch: () => failure("Unavailable", "Egress request failed."),
                    }),
            };
        }
    }
    for (const provider of providers) {
        const { kind, name, driver } = provider;
        const key = kind + ":" + name;
        if (!name.trim() || name !== name.trim() || seen.has(key) || !driver.version.trim())
            throw new TypeError("Invalid or duplicate host provider " + key);
        seen.add(key);
        switch (kind) {
            case "adapter":
                adapters.set(name, { version: driver.version, open: driver.open.bind(driver) });
                break;
            case "function":
                externalFunctions[name] = { version: driver.version, run: driver.run };
                break;
            case "action":
                externalActions[name] = { ...driver };
                break;
            case "egress":
                outbound[name] = driver;
                break;
            default:
                throw new TypeError("Unknown host provider");
        }
    }
    return { adapters, registry: egressCatalog(outbound), externalActions, externalFunctions };
}
