import { usesActionState } from "@party-stack/ontology-spec";
import { verifyRelease } from "@party-stack/ontology-storage/module";
import { Effect, Redacted, Stream } from "effect";
import { BackendError } from "./errors.js";
import {
    CurrentInvocation,
    executeModuleFunction,
    executeModuleStream,
    withHandlerImports,
} from "./invocation.js";
import { moduleAction } from "./moduleAction.js";
import { statefulAction } from "./operation.js";
import type { OwnedModuleOptions } from "./owned.js";
import type { ModuleRelease, ActionMode } from "@party-stack/ontology-spec";

type Handler = NonNullable<OwnedModuleOptions["functions"]>[string];
type Operation = NonNullable<OwnedModuleOptions["externalActions"]>[string];
export const isExternalAction = (value: Operation) =>
    typeof value === "object" &&
    value !== null &&
    (("run" in value &&
        typeof value.run === "function" &&
        !("mutate" in value) &&
        (value.receipts === undefined ||
            (typeof value.receipts?.sourceId === "string" &&
                !!value.receipts.sourceId.trim() &&
                Number.isSafeInteger(value.receipts.resultRetentionMs) &&
                value.receipts.resultRetentionMs > 0))) ||
        ("mutate" in value && typeof value.mutate === "function" && !("run" in value)));

export interface FunctionResolvers {
    /** Explicitly opt in to the host's JavaScript execution policy. Receives
     * only verified sources, once per distinct artifact in the bundle. */
    readonly loadJavaScript?: (artifact: {
        readonly kind: "function" | "adapter" | "actionType" | "egress";
        /** Stateful action types use the guestAction bridge for the two-way
         * transaction protocol. Edits use the same read view as a function. */
        readonly mode?: ActionMode;
        readonly stream?: true;
        readonly id: string;
        readonly source: ModuleRelease["artifacts"][string];
    }) => Effect.Effect<Readonly<Record<string, unknown>>, BackendError>;
    /** Host-specific resources stay outside the release. Resolve each import
     * by both its logical name and the exact version the author pinned. */
    readonly externalActions?: Readonly<Record<string, { readonly version: string } & Operation>>;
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

    const externalActions = new Map<string, Operation>();
    for (const [name, ref] of Object.entries(manifest.implementation.actionTypes ?? {})) {
        if (ref.kind === "private") continue;
        if (ref.kind !== "external") {
            if (!bindings.loadJavaScript)
                return yield* invalid("No JavaScript loader was supplied for module actions.");
            continue;
        }
        const provider = bindings.externalActions;
        const entry = provider && Object.hasOwn(provider, ref.external) ? provider[ref.external] : undefined;
        if (!entry || entry.version !== ref.version || !isExternalAction(entry))
            return yield* invalid("Unresolved action import for " + name + ".");
        // A different binding or version cannot inherit a pending dispatch's receipt.
        externalActions.set(
            name,
            "run" in entry && entry.receipts
                ? {
                      run: entry.run,
                      receipts: {
                          sourceId: JSON.stringify([ref.external, ref.version, entry.receipts.sourceId]),
                          resultRetentionMs: entry.receipts.resultRetentionMs,
                      },
                  }
                : entry
        );
    }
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
    return { manifest, artifacts, functions, externalActions };
});
export const resolveRelease = Effect.fn("Module.resolve")(function* (
    bundle: ModuleRelease,
    bindings: FunctionResolvers = {}
) {
    const { manifest, artifacts, functions, externalActions } = yield* preflightRelease(bundle, bindings);
    const loaded = new Map<string, Readonly<Record<string, unknown>>>();
    const load = Effect.fnUntraced(function* (
        name: string,
        ref: { artifact: string; export: string },
        streaming: boolean,
        mode?: ActionMode
    ) {
        if (!bindings.loadJavaScript)
            return yield* invalid("No JavaScript loader was supplied for " + name + ".");
        const key = (streaming ? "stream" : (mode ?? "function")) + ":" + ref.artifact;
        let exports = loaded.get(key);
        if (!exports) {
            exports = yield* bindings.loadJavaScript({
                kind: mode ? "actionType" : "function",
                ...(mode && { mode }),
                ...(streaming && { stream: true as const }),
                id: ref.artifact,
                source: artifacts[ref.artifact]!,
            });
            loaded.set(key, exports);
        }
        const run = Object.hasOwn(exports, ref.export) ? exports[ref.export] : undefined;
        if (typeof run !== "function") return yield* invalid("Missing JavaScript export for " + name + ".");
        return (params: unknown, api: unknown) => run(params, api) as unknown;
    });
    const actions = new Map<string, ReturnType<typeof moduleAction>>();
    for (const [name, ref] of Object.entries(manifest.implementation.actionTypes ?? {})) {
        if (ref.kind === "private" || ref.kind === "external") continue;
        if (usesActionState(ref)) {
            externalActions.set(
                name,
                statefulAction(
                    manifest,
                    name,
                    ref,
                    yield* load(name, ref, false, ref.mode),
                    ref.afterCommit
                        ? yield* load(
                              name,
                              { artifact: ref.artifact, export: ref.afterCommit },
                              false,
                              ref.mode
                          )
                        : undefined
                )
            );
            continue;
        }
        const action = manifest.ontology.actionTypes.find((a) => a.name === name)!;
        actions.set(name, moduleAction(manifest, action, yield* load(name, ref, false, ref.mode)));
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
        const restrict = withHandlerImports(manifest.implementation.functions[name]!.imports);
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
        ...(externalActions.size && { externalActions: Object.fromEntries(externalActions) }),
        ...(actions.size && { mutators: Object.fromEntries(actions) }),
    };
});
