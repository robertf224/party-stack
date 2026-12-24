import { verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect, Redacted } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import type { OwnedModuleOptions } from "./owned.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";

type Handler = NonNullable<OwnedModuleOptions["functions"]>[string];
export interface FunctionResolvers {
    /** Explicitly opt in to the host's JavaScript execution policy. Receives
     * only verified sources, once per distinct artifact in the bundle. */
    readonly loadJavaScript?: (artifact: {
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
export const resolveRelease = Effect.fn("Module.resolve")(function* (
    bundle: ModuleRelease,
    bindings: FunctionResolvers = {}
) {
    const { manifest, artifacts } = yield* Effect.try({
        try: () => verifyRelease(bundle),
        catch: (cause) => invalid("Invalid module release.", cause),
    });
    const functions = new Map<string, Handler>();
    const loaded = new Map<string, Readonly<Record<string, unknown>>>();
    const references = Object.entries(manifest.implementation.functions);
    for (const [name, ref] of references) {
        if (ref.external === undefined) continue;
        const entry =
            bindings.externalFunctions && Object.hasOwn(bindings.externalFunctions, ref.external)
                ? bindings.externalFunctions[ref.external]
                : undefined;
        if (!entry || entry.version !== ref.version || typeof entry.run !== "function")
            return yield* invalid("Unresolved import for " + name + ".");
        functions.set(name, entry.run);
    }
    for (const [name, ref] of references) {
        if (ref.artifact === undefined) continue;
        if (!bindings.loadJavaScript)
            return yield* invalid("No JavaScript loader was supplied for " + name + ".");
        let exports = loaded.get(ref.artifact);
        if (!exports) {
            exports = yield* bindings.loadJavaScript({ id: ref.artifact, source: artifacts[ref.artifact]! });
            loaded.set(ref.artifact, exports);
        }
        const run = Object.hasOwn(exports, ref.export) ? exports[ref.export] : undefined;
        if (typeof run !== "function") return yield* invalid("Missing JavaScript export for " + name + ".");
        functions.set(name, (_tx, parameters) =>
            Effect.tryPromise({
                try: async () => run(parameters) as unknown,
                catch: (cause) => classifyBackendFailure("executeFunction", cause),
            })
        );
    }
    return { module: manifest, functions: Object.fromEntries(functions) };
});
