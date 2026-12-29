import { BackendError } from "@party-stack/ontology-backend";
import { actionExpressions } from "@party-stack/ontology-backend/actions";
import {
    deploy,
    type OwnedBackendService,
    type OwnedModuleOptions,
} from "@party-stack/ontology-backend/owned";
import {
    CurrentActionAuthorization,
    CurrentQueryAuthorization,
    CurrentExecutionContext,
    CurrentUser,
    receiptScope,
} from "@party-stack/ontology-backend/policy";
import {
    exportedOntology,
    type ModuleRelease,
    type ReleaseManifest,
    type PrivateComponent,
    type OntologyIR,
} from "@party-stack/ontology-spec";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import {
    buildModule,
    moduleFingerprint,
    readComponent,
    readEntry,
    verifyRelease,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { deliveryStore, invalid, type Receive } from "./deliveryStore.js";
import { properties } from "./events.js";
import { fingerprint } from "./identity.js";
import {
    activateDeliveries,
    deliveryScope,
    type DeliveryRunner,
    type HostedDeliveries,
} from "./receivers.js";

const denied = (message: string, kind: BackendError["kind"] = "InvalidConfiguration") =>
    new BackendError({
        operation: "component",
        kind,
        retryable: false,
        actionOutcome: "not-committed",
        message,
    });

export const hasComponentActions = (manifest: ReleaseManifest) =>
    Object.values(manifest.implementation?.actions ?? {}).some((a) => a.kind === "component");

interface Output {
    readonly backend: OwnedBackendService;
    readonly surface: OntologyIR;
    readonly context: (user: UserId) => Record<string, unknown>;
}

// A receiver is a portable private action in the same transaction as its
// delivery. Never invoke a user closure on a transaction or reflect the
// parent invocation's authorization, arguments, or continuation to state.
function callbacks(component: PrivateComponent, backend: OwnedBackendService): Receive {
    const handlers = new Map(
        Object.entries(component.receive ?? {}).map(([kind, name]) => {
            const action = backend.storage.ir.actionTypes.find((t) => t.name === name)!;
            const fields = action.parameters.map((p) => p.name);
            return [kind, { name, fields }];
        })
    );
    return (kind, event) => {
        const handler = handlers.get(kind);
        if (!handler) return Effect.void;
        // Omission in an action preserves the old property. A lifecycle
        // event is a snapshot, so an absent optional field must clear it.
        const parameters = Object.fromEntries(
            handler.fields.map((key) => [key, event[key as keyof typeof properties] ?? null])
        );
        return backend
            .applyAction({ id: crypto.randomUUID(), name: handler.name, parameters })
            .pipe(
                Effect.asVoid,
                Effect.provideService(CurrentActionAuthorization, undefined),
                Effect.provideService(CurrentQueryAuthorization, undefined),
                Effect.provideService(CurrentExecutionContext, undefined),
                Effect.provideService(CurrentUser, undefined)
            );
    };
}

const catalog = Table.make<readonly string[]>({ name: "party-stack:subscription:components" });

// The catalog survives removal of the last public entry point. Existing
// deliveries must drain, including after evictions. A new install supersedes
// a component only by its lexical name in this particular parent instance.
const installed = Effect.fn("Components.open")(function* (
    address: object,
    declared: ReadonlyMap<string, string>
) {
    const { tables, owner, namespace } = yield* Runtime;
    const key = moduleFingerprint([owner, namespace, address]);
    return yield* tables.transaction(() =>
        Effect.gen(function* () {
            const prior = (yield* tables.get(catalog, key, { forUpdate: true })) ?? [];
            const definitions = new Map<string, string>();
            for (const raw of prior) {
                const { name } = yield* Effect.try({
                    try: () => readComponent(raw),
                    catch: () => invalid("Invalid private component."),
                });
                definitions.set(name, raw);
            }
            let changed = false;
            for (const [name, raw] of declared) {
                if (definitions.get(name) !== raw) changed = true;
                definitions.set(name, raw);
            }
            if (changed) yield* tables.put(catalog, key, [...definitions.values()]);
            return [...definitions.values()].map(readComponent);
        })
    );
});

/** Bind only the component entry points actually referenced by the release.
 * Every later domain operation goes through a fresh view of the submitting
 * user. No guest code runs during acceptance or installation. */
export function prepareComponents(input: ModuleRelease, environments?: HostedDeliveries["environments"]) {
    const { manifest, artifacts } = hasComponentActions(input.manifest) ? verifyRelease(input) : input;
    const { ontology: ir } = manifest;
    const mutators: Record<string, NonNullable<OwnedModuleOptions["mutators"]>[string]> = Object.create(null);
    const declared = new Map<string, string>();
    const active = new Map<string, DeliveryRunner>();
    for (const [name, action] of Object.entries(manifest.implementation.actions ?? {})) {
        if (action.kind !== "component") continue;
        const source = artifacts[action.component]!;
        const component = readComponent(source);
        declared.set(component.name, source);
        const entry = readEntry(ir, name, artifacts[action.artifact]!);
        mutators[name] = Effect.fn("Component.accept")(function* (tx, request) {
            const runner = active.get(component.name);
            if (!runner) return yield* denied("Component is not active.");
            const context = yield* CurrentExecutionContext;
            const auth = yield* CurrentActionAuthorization;
            const scope = auth?.scope ?? receiptScope(context ?? {});
            if ((yield* CurrentUser) === undefined)
                return yield* denied("A durable action requires an authenticated user.", "Forbidden");
            const parameters = yield* actionExpressions({ ir, tx, request, context }).resolve;
            const id = fingerprint([scope, name, request.id]);
            yield* runner.start(entry.delivery, { id, parameters, submission: { action: name } }).pipe(
                Effect.mapError((cause) =>
                    cause instanceof BackendError
                        ? cause
                        : new BackendError({
                              operation: "component",
                              kind: cause._tag === "RuntimeError" ? "InvalidRequest" : "Unavailable",
                              retryable: cause._tag !== "RuntimeError",
                              actionOutcome: "not-committed",
                              message: "Unable to start the durable action.",
                          })
                )
            );
            return entry.receipt ? { [entry.receipt]: id } : undefined;
        });
    }
    const activate = Effect.fn("Component.activate")(function* (
        address: object,
        source: Pick<HostedDeliveries, "owner" | "forUser">
    ) {
        const outputs: Output[] = [];
        const runtime = yield* Runtime;
        for (const component of yield* installed(address, declared)) {
            const { name, state } = component;
            const identity = moduleFingerprint([name, address]);
            const scope = deliveryScope(identity, ir);
            const storeKey = fingerprint([runtime.owner, runtime.namespace, scope]);
            let receive: Receive | undefined;
            if (state) {
                const installation = yield* deploy(buildModule(state), {
                    namespace: "component-" + storeKey,
                    history: { maxCommits: 0 },
                });
                const backend = yield* installation.open;
                receive = callbacks(component, backend);
                if (component.exports)
                    outputs.push({
                        backend,
                        surface: exportedOntology(state.ontology, component.exports),
                        context: (user: UserId) =>
                            state.ontology.user ? { user: replicaOwner({ user }) } : {},
                    });
            }
            const store = yield* deliveryStore(scope, receive);
            if (!declared.has(name) && !store.initial?.active) continue;
            const runner = yield* activateDeliveries(
                { ...source, ir, identity, functions: manifest.implementation.functions, environments },
                store
            );
            yield* Effect.acquireRelease(
                Effect.sync(() => {
                    active.set(name, runner);
                }),
                () =>
                    Effect.sync(() => {
                        if (active.get(name) === runner) active.delete(name);
                    })
            );
        }
        return outputs;
    });
    return { mutators, activate };
}
