import { BackendError } from "@party-stack/ontology-backend";
import { actionExpressions, executeAction } from "@party-stack/ontology-backend/actions";
import {
    deploy,
    type OwnedBackendService,
    type OwnedModuleOptions,
} from "@party-stack/ontology-backend/owned";
import {
    CurrentActionAuthorization,
    CurrentExecutionContext,
    CurrentUser,
    receiptScope,
} from "@party-stack/ontology-backend/policy";
import {
    activityOwner,
    preparePrivateActions,
    exportedOntology,
    type ModuleRelease,
    type ReleaseManifest,
    type PrivateModule,
    type OntologyIR,
} from "@party-stack/ontology-spec";
import { replicaOwner, type UserId } from "@party-stack/ontology-spec/utils";
import { decodeValue } from "@party-stack/ontology-storage/driver";
import {
    buildModule,
    moduleFingerprint,
    readActivity,
    readEntry,
    verifyRelease,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect, Context } from "effect";
import { deliverPrivate } from "./delivery.js";
import { invalid, type ContinuationOwner, type Receive, type Run } from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import {
    activateDeliveries,
    deliveryScope,
    type DeliveryRunner,
    type HostedDeliveries,
} from "./receivers.js";

const denied = (message: string, kind: BackendError["kind"] = "InvalidConfiguration") =>
    new BackendError({
        operation: "implementation",
        kind,
        retryable: false,
        actionOutcome: "not-committed",
        message,
    });

export const hasPrivateActions = (manifest: ReleaseManifest) =>
    Object.values(manifest.implementation?.actionTypes ?? {}).some((a) => a.kind === "private");

interface Output {
    readonly backend: OwnedBackendService;
    readonly surface: OntologyIR;
    readonly context: (user: UserId) => Record<string, unknown>;
}

// A receiver is a portable private action in the same transaction as its
// delivery. Never invoke a user closure on a transaction or reflect the
// parent invocation's authorization, arguments, or continuation to state.
function callbacks(activity: PrivateModule, backend: OwnedBackendService): Receive {
    const handlers = new Map(
        Object.entries(activity.receive ?? {}).map(([kind, name]) => {
            const action = backend.storage.ir.actionTypes.find((t) => t.name === name)!;
            const fields = action.parameters.map((p) => p.name);
            return [kind, { name, fields }];
        })
    );
    return (kind, event, operationId) => {
        const handler = handlers.get(kind);
        if (!handler) return Effect.void;
        // Omission in an action preserves the old property. A lifecycle
        // event is a snapshot, so an absent optional field must clear it.
        const parameters = Object.fromEntries(handler.fields.map((key) => [key, event[key] ?? null]));
        return deliverPrivate(backend, {
            id: operationId ?? crypto.randomUUID(),
            name: handler.name,
            parameters,
        });
    };
}

const catalog = Table.make<readonly string[]>({ name: "party-stack:subscription:components" });

// Resolve replacements by name before checking receiver signatures. A new
// release can replace a retired ABI, but every retained activity must still
// pass full validation, including entries left to drain without a new binding.
export function reconcileActivities(prior: readonly string[], declared: ReadonlyMap<string, string>) {
    const definitions = new Map<string, string>();
    for (const raw of prior) {
        const header = decodeValue(raw);
        if (
            !header ||
            typeof header !== "object" ||
            !("name" in header) ||
            typeof header.name !== "string" ||
            definitions.has(header.name)
        )
            throw new TypeError("Invalid private activity catalog.");
        definitions.set(header.name, raw);
    }
    let changed = false;
    for (const [name, raw] of declared) {
        if (definitions.get(name) !== raw) changed = true;
        definitions.set(name, raw);
    }
    const activities = Array.from(definitions, ([name, raw]) => {
        const activity = readActivity(raw);
        if (activity.name !== name) throw new TypeError("Mismatched private activity.");
        return activity;
    });
    return { activities, update: changed ? [...definitions.values()] : undefined };
}

// The catalog survives removal of the last public entry point. Existing
// deliveries must drain, including after evictions. A new install supersedes
// an activity only by its lexical name in this particular parent instance.
const installed = Effect.fn("PrivateModule.open")(function* (
    address: object,
    declared: ReadonlyMap<string, string>
) {
    const { tables, owner, namespace } = yield* Runtime;
    const key = moduleFingerprint([owner, namespace, address]);
    return yield* tables.transaction(() =>
        Effect.gen(function* () {
            const prior = (yield* tables.get(catalog, key, { forUpdate: true })) ?? [];
            const { activities, update } = yield* Effect.try({
                try: () => reconcileActivities(prior, declared),
                catch: () => invalid("Invalid private activity."),
            });
            if (update) yield* tables.put(catalog, key, update);
            return activities;
        })
    );
});

/** Bind only the activity entry points actually referenced by the release.
 * Every later domain operation goes through a fresh view of the submitting
 * user. No guest code runs during acceptance or installation. */
export function prepareModules(input: ModuleRelease, environments?: HostedDeliveries["environments"]) {
    const { manifest, artifacts } = hasPrivateActions(input.manifest) ? verifyRelease(input) : input;
    const { ontology: ir } = manifest;
    const mutators: Record<string, NonNullable<OwnedModuleOptions["mutators"]>[string]> = Object.create(null);
    const declared = new Map<string, string>();
    const active = new Map<string, DeliveryRunner>();
    // Only an installed receiver can reenter an action. A public request can
    // submit a new run, but cannot specify a private receiver or supply its saved values.
    type VerifiedModule = { key: string; actions: ReturnType<typeof preparePrivateActions>["actions"] };
    const implementations = new Map<string, VerifiedModule>();
    const continuation = Context.Reference<
        | {
              readonly operation: string;
              readonly run: Run;
              readonly implementation: VerifiedModule;
          }
        | undefined
    >("@party-stack/ontology-subscriptions/Continuation", { defaultValue: () => undefined });
    const prepareAtomic: NonNullable<HostedDeliveries["prepareAtomic"]> = Effect.fnUntraced(
        function* (run, definition, source) {
            const name = run.submission.action;
            const implementation = implementations.get(name);
            if (!implementation || implementation.key !== fingerprint(definition) || !source.principal)
                return yield* denied("The action implementation changed.");
            const { projection } = yield* source.principal;
            const visible = projection.visible.actionTypes.find((a) => a.name === name);
            if (!visible) return yield* denied("This action is no longer available.", "Forbidden");
            // The authority re-resolves hidden bindings, validates references
            // and authorizes the entry action in the same transaction as its edits.
            const parameters = Object.fromEntries(
                visible.parameters
                    .filter((p) => Object.hasOwn(run.values, p.name))
                    .map((p) => [p.name, run.values[p.name]])
            );
            const id = crypto.randomUUID();
            return source.backend
                .applyAction({ id, name, parameters })
                .pipe(
                    Effect.provideService(continuation, { operation: id, run, implementation }),
                    Effect.asVoid
                );
        }
    );
    for (const [name, action] of Object.entries(manifest.implementation.actionTypes ?? {})) {
        if (action.kind !== "private") continue;
        const source = artifacts[action.activity];
        if (typeof source !== "string") throw new TypeError("Expected a private module artifact.");
        const activity = readActivity(source);
        declared.set(activity.name, source);
        const entry = readEntry(ir, name, artifacts[action.artifact]!, activity);
        const implementation = {
            key: fingerprint(entry.handlers),
            actions: preparePrivateActions(ir, entry.handlers).actions,
        };
        implementations.set(name, implementation);
        mutators[name] = Effect.fn("PrivateModule.apply")(function* (tx, request) {
            const runner = active.get(activity.name);
            if (!runner) return yield* denied("Private module is not active.");
            const context = yield* CurrentExecutionContext;
            const auth = yield* CurrentActionAuthorization;
            const scope = auth?.scope ?? receiptScope(context ?? {});
            if ((yield* CurrentUser) === undefined)
                return yield* denied("A durable action requires an authenticated user.", "Forbidden");
            const parameters = yield* actionExpressions({ ir, tx, request, context }).resolve;
            const resume = yield* continuation;
            if (resume?.operation === request.id) {
                const { run } = resume;
                const requestBody = implementation.actions.get(run.actionType)?.request;
                if (
                    resume.implementation !== implementation ||
                    requestBody?.kind !== "atomic" ||
                    run.user !== (yield* CurrentUser)
                )
                    return yield* denied("Invalid implementation continuation.", "Forbidden");
                for (const p of entry.handlers.parameters)
                    if (fingerprint([parameters[p.name]]) !== fingerprint([run.values[p.name]]))
                        return yield* denied("The action's bindings changed.", "Forbidden");
                const action = { ...requestBody.action, name };
                yield* executeAction({
                    ir: { ...ir, actionTypes: ir.actionTypes.map((a) => (a.name === name ? action : a)) },
                    tx,
                    context,
                    request: { ...request, parameters: run.values },
                });
                return entry.receipt ? { [entry.receipt]: run.id } : undefined;
            }
            const id = fingerprint([scope, name, request.id]);
            yield* runner.start(entry.handlers, { id, parameters, submission: { action: name } }).pipe(
                Effect.mapError((cause) =>
                    cause instanceof BackendError
                        ? cause
                        : new BackendError({
                              operation: "implementation",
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
    const activate = Effect.fn("PrivateModule.activate")(function* (
        address: object,
        source: Pick<HostedDeliveries, "owner" | "forUser">
    ) {
        const outputs: Output[] = [];
        const runtime = yield* Runtime;
        for (const activity of yield* installed(address, declared)) {
            const { name, state } = activity;
            const identity = moduleFingerprint([name, address]);
            const scope = deliveryScope(identity, ir);
            const storeKey = fingerprint([runtime.owner, runtime.namespace, scope]);
            let receive: Receive | undefined;

            let owner: ContinuationOwner | undefined;
            if (state) {
                const installation = yield* deploy(buildModule(state), {
                    namespace: "component-" + storeKey,
                    history: { maxCommits: 0 },
                });
                const backend = yield* installation.open;
                receive = callbacks(activity, backend);

                const slot = activityOwner(activity);
                if (slot) owner = { backend, ...slot };
                if (activity.exports)
                    outputs.push({
                        backend,
                        surface: exportedOntology(state.ontology, activity.exports),
                        context: (user: UserId) =>
                            state.ontology.user ? { user: replicaOwner({ user }) } : {},
                    });
            }
            const { runner, store } = yield* activateDeliveries(
                {
                    ...source,
                    ir,
                    identity,
                    functions: manifest.implementation.functions,
                    environments,
                    prepareAtomic,
                },
                { receive, owner, retired: !declared.has(name) }
            );
            if (!declared.has(name) && !store.hasPending) continue;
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
