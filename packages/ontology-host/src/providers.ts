import { verifyRelease } from "@party-stack/ontology-storage/module";
import type { BackendAdapter } from "./binding.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

type Action = NonNullable<FunctionResolvers["externalActions"]>[string];
type Handler = NonNullable<FunctionResolvers["externalFunctions"]>[string];

/** One immutable roster of the target's trusted drivers. Only the public
 * binding (never its driver or credentials) belongs in a release. */
export const adapterProvider = (name: string, driver: BackendAdapter) =>
    ({ kind: "adapter", name, driver }) as const;
export const actionProvider = (name: string, driver: Action) => ({ kind: "action", name, driver }) as const;
export const functionProvider = (name: string, driver: Handler) =>
    ({ kind: "function", name, driver }) as const;

export type HostProvider = ReturnType<
    typeof adapterProvider | typeof actionProvider | typeof functionProvider
>;

export function indexProviders(providers: readonly HostProvider[] = []) {
    const adapters = new Map<
        string,
        { version: string; manifest?: ReleaseManifest; open: BackendAdapter["open"] }
    >();
    const externalActions: Record<string, Action> = Object.create(null);
    const externalFunctions: Record<string, Handler> = Object.create(null);
    const seen = new Set<string>();
    for (const provider of providers) {
        const { kind, name, driver } = provider;
        const key = kind + ":" + name;
        const release = kind === "adapter" && driver.release ? verifyRelease(driver.release) : undefined;
        const version = release?.id ?? driver.version;
        if (
            !name.trim() ||
            name !== name.trim() ||
            seen.has(key) ||
            !version?.trim() ||
            (release && driver.version !== undefined)
        )
            throw new TypeError("Invalid or duplicate host provider " + key);
        seen.add(key);
        switch (kind) {
            case "adapter":
                adapters.set(name, { version, manifest: release?.manifest, open: driver.open.bind(driver) });
                break;
            case "function":
                externalFunctions[name] = { version: driver.version, run: driver.run };
                break;
            case "action":
                externalActions[name] = { ...driver };
                break;
            default:
                throw new TypeError("Unknown host provider");
        }
    }
    return { adapters, externalActions, externalFunctions };
}
