import { verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect, Redacted } from "effect";
import { BackendError } from "./errors.js";
import { executeModuleFunction, withFixedEgress } from "./invocation.js";
import type { OwnedModuleOptions } from "./owned.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";

type Handler = NonNullable<OwnedModuleOptions["functions"]>[string];
export interface FunctionResolvers {
    /** Explicitly opt in to the host's JavaScript execution policy. Receives
     * only verified sources, once per distinct artifact in the bundle. */
    readonly loadJavaScript?: (artifact: {
        readonly kind: "function" | "adapter";
        readonly id: string;
        readonly source: string;
    }) => Effect.Effect<Readonly<Record<string, unknown>>, BackendError>;
    /** Host-specific resources stay outside the release. Resolve each import
     * by both its logical name and the exact version the author pinned. */
    readonly externalFunctions?: Readonly<
        Record<string, { readonly version: string; readonly run: Handler }>
    >;
}
const invalid = (message: string, cause?: unknown) =>
    new BackendError({
        operation: "deploy",
        kind: "InvalidConfiguration",
        retryable: false,
        message,
        ...(cause !== undefined && { cause: Redacted.make(cause) }),
    });

/** Use the same bindings for immediate deployment and a resumable upgrade.
 * Resolution precedes storage changes and never runs inside retryable SQL. */
export const preflightRelease = Effect.fn("Module.preflight")(function* (
    bundle: ModuleRelease,
    bindings: FunctionResolvers = {}
) {
    const { manifest, artifacts } = yield* Effect.try({
        try: () => verifyRelease(bundle),
        catch: (cause) => invalid("Invalid module release.", cause),
    });
    const functions = new Map<string, Handler>();

    const references = Object.entries(manifest.implementation.functions);
    for (const [name, ref] of references) {
        if (ref.external === undefined) {
            if (!bindings.loadJavaScript)
                return yield* invalid("No JavaScript loader was supplied for " + name + ".");
            continue;
        }
        const entry =
            bindings.externalFunctions && Object.hasOwn(bindings.externalFunctions, ref.external)
                ? bindings.externalFunctions[ref.external]
                : undefined;
        if (!entry || entry.version !== ref.version || typeof entry.run !== "function")
            return yield* invalid("Unresolved import for " + name + ".");
        functions.set(name, entry.run);
    }
    return { manifest, artifacts, functions };
});
export const resolveRelease = Effect.fn("Module.resolve")(function* (
    bundle: ModuleRelease,
    bindings: FunctionResolvers = {}
) {
    const { manifest, artifacts, functions } = yield* preflightRelease(bundle, bindings);
    const loaded = new Map<string, Readonly<Record<string, unknown>>>();
    for (const [name, ref] of Object.entries(manifest.implementation.functions)) {
        if (ref.artifact === undefined) continue;
        if (!bindings.loadJavaScript)
            return yield* invalid("No JavaScript loader was supplied for " + name + ".");
        let exports = loaded.get(ref.artifact);
        if (!exports) {
            exports = yield* bindings.loadJavaScript({
                kind: "function",
                id: ref.artifact,
                source: artifacts[ref.artifact]!,
            });
            loaded.set(ref.artifact, exports);
        }
        const run = Object.hasOwn(exports, ref.export) ? exports[ref.export] : undefined;
        if (typeof run !== "function") return yield* invalid("Missing JavaScript export for " + name + ".");
        functions.set(name, (tx, parameters) =>
            executeModuleFunction(manifest, tx, parameters, (params, api) => run(params, api) as unknown)
        );
    }
    for (const [name, handler] of functions) {
        const restrict = withFixedEgress(manifest.implementation.functions[name]!.egress);
        functions.set(name, (tx, params) => restrict(Effect.suspend(() => handler(tx, params))));
    }
    return { module: manifest, functions: Object.fromEntries(functions) };
});
