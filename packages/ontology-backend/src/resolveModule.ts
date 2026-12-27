import { verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect, Redacted, Stream } from "effect";
import { BackendError } from "./errors.js";
import {
    CurrentInvocation,
    executeModuleFunction,
    executeModuleStream,
    withFixedEgress,
} from "./invocation.js";
import { moduleAction } from "./moduleAction.js";
import type { OwnedModuleOptions } from "./owned.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";

type Handler = NonNullable<OwnedModuleOptions["functions"]>[string];
export interface FunctionResolvers {
    /** Explicitly opt in to the host's JavaScript execution policy. Receives
     * only verified sources, once per distinct artifact in the bundle. */
    readonly loadJavaScript?: (artifact: {
        readonly kind: "function" | "adapter";
        readonly stream?: true;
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

    if (
        Object.values(manifest.implementation.actions ?? {}).some((ref) => ref.kind !== "workflow") &&
        !bindings.loadJavaScript
    )
        return yield* invalid("No JavaScript loader was supplied for module actions.");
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
    const load = Effect.fnUntraced(function* (
        name: string,
        ref: { artifact: string; export: string },
        streaming: boolean
    ) {
        if (!bindings.loadJavaScript)
            return yield* invalid("No JavaScript loader was supplied for " + name + ".");
        const key = streaming ? "stream:" + ref.artifact : ref.artifact;
        let exports = loaded.get(key);
        if (!exports) {
            exports = yield* bindings.loadJavaScript({
                kind: "function",
                ...(streaming && { stream: true as const }),
                id: ref.artifact,
                source: artifacts[ref.artifact]!,
            });
            loaded.set(key, exports);
        }
        const run = Object.hasOwn(exports, ref.export) ? exports[ref.export] : undefined;
        if (typeof run !== "function") return yield* invalid("Missing JavaScript export for " + name + ".");
        return (params: Record<string, unknown>, api: unknown) => run(params, api) as unknown;
    });
    const actions = new Map<string, ReturnType<typeof moduleAction>>();
    for (const [name, ref] of Object.entries(manifest.implementation.actions ?? {})) {
        if (ref.kind === "workflow") continue;
        const action = manifest.ontology.actionTypes.find((a) => a.name === name)!;
        actions.set(name, moduleAction(manifest, action, yield* load(name, ref, false)));
    }
    for (const [name, ref] of Object.entries(manifest.implementation.functions)) {
        if (ref.artifact === undefined) continue;
        const streaming =
            manifest.ontology.functions.find((fn) => fn.name === name)?.returnType.kind === "stream";
        const run = yield* load(name, ref, streaming);
        functions.set(name, (tx, parameters) =>
            (streaming ? executeModuleStream : executeModuleFunction)(manifest, tx.snapshot, parameters, run)
        );
    }
    for (const [name, handler] of functions) {
        const restrict = withFixedEgress(manifest.implementation.functions[name]!.egress);
        functions.set(name, (reader, params) => {
            const run = handler(reader, params);
            return Stream.isStream(run)
                ? Stream.unwrap(
                      restrict(
                          Effect.map(CurrentInvocation, (invocation) =>
                              run.pipe(Stream.provideService(CurrentInvocation, invocation))
                          )
                      )
                  )
                : restrict(run);
        });
    }
    return {
        module: manifest,
        functions: Object.fromEntries(functions),
        ...(actions.size && { mutators: Object.fromEntries(actions) }),
    };
});
