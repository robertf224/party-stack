import { BackendError } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { invoker, type DeliveryOptions, type HostedDeliveries, type Receipt } from "./invocation.js";
export type { HostedDeliveries } from "./invocation.js";
import {
    preparePrivateActions,
    prepareInvocation,
    cloneDefinition,
    recordExpression,
    inputPath,
    analyzeSubscription,
    type PrivateActions,
    type OnceSubscription,
    type OntologyIR,
    type PrivateMessage,
    type PrivateReply,
} from "@party-stack/ontology-spec";
import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import {
    ontologyDefinitionContractSignature,
    type OntologyStorageError,
} from "@party-stack/ontology-storage";
import { Runtime, type RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Schema, Scope } from "effect";
import { sourceIssue, receiptWindow, dispatchAction } from "./delivery.js";
import {
    invalid,
    type Definition,
    type ContinuationOwner,
    type Receive,
    type Claim,
    deliveryStore,
    type Run,
    type DeliveryState,
    type DeliveryStore,
} from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import type { Submission } from "./events.js";
type Values = Record<string, unknown>;
type Installation = PrivateActions | OnceSubscription;
interface Message {
    actionType: string;
    parameters: Values;
    metadata?: Values;
    wait?: boolean;
}
export interface DeliveryRunner {
    readonly start: (
        source: Installation,
        request: { id: string; parameters: Values; at?: number; submission?: Submission }
    ) => Effect.Effect<DeliveryState, BackendError | RuntimeError | OntologyStorageError>;
    readonly state: (id: string) => Effect.Effect<DeliveryState | undefined, BackendError>;
}
export const deliveryScope = (identity: string, ir: OntologyIR) => fingerprint([identity, ir.id]);

/** Bind an ordinary one-shot listener directly to its action. A query is a
 * gate on this delivery. After it opens, retries no longer consult the query. */
function bindOnce(ir: OntologyIR, rule: OnceSubscription) {
    const plan = analyzeSubscription(ir, rule);
    if (plan.kind !== "once") throw new TypeError("Expected a one-shot subscription.");
    const { action, gate } = plan;
    const fields = action.parameters.filter((p) => Object.hasOwn(rule.parameters, p.name));
    const parameters = recordExpression(Object.fromEntries(fields.map((p) => [p.name, inputPath(p.name)])));
    const request = prepareInvocation(
        ir,
        [...fields],
        { kind: "applyAction", action: action.name, parameters },
        rule.onResult ? "$receipt" : undefined
    );
    return { rule, gate, request };
}

/** Private actions are independently addressable. Validation of the emitted
 * message happens before the receipt commits, including on cold activation. */
function bindPrivate(ir: OntologyIR, handlers: PrivateActions) {
    const { start, actions } = preparePrivateActions(ir, handlers);
    const decode = (fields: PrivateActions["parameters"]) =>
        Schema.decodeUnknownSync(Schema.toEncoded(compileEffectStruct(ir, fields)), {
            onExcessProperty: "error",
        });
    const accept = decode(handlers.parameters);
    const codecs = new Map(Array.from(actions, ([name, action]) => [name, decode(action.parameters)]));
    function message(input: PrivateMessage): Message {
        const action = actions.get(input.actionType);
        if (!action) throw new TypeError("Unknown private action.");
        const parameters = codecs.get(input.actionType)!(input.parameters) as Values;
        return {
            actionType: input.actionType,
            parameters,
            metadata: action.metadata,
            wait: action.request.kind === "waitFor" && !!action.request.query,
        };
    }
    return {
        actions,
        handlers,
        message,
        start: (values: Values) => message(start(accept(values) as Values).subscription!),
    };
}
function bind(ir: OntologyIR, definition: Definition) {
    return definition.once ? bindOnce(ir, definition.once) : bindPrivate(ir, definition.handlers);
}
type Bound = ReturnType<typeof bind>;
export const activateDeliveries = Effect.fn("Delivery.activate")(function* (
    options: DeliveryOptions | HostedDeliveries,
    projection?: {
        readonly owner?: ContinuationOwner;
        readonly receive?: Receive;
        readonly retired: boolean;
    }
): Effect.fn.Return<
    { runner: DeliveryRunner; store: DeliveryStore },
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { owner, identity, ir } = options;
    const hosted = "forUser" in options;
    if (!hosted) {
        const issue = sourceIssue(ir, options);
        if (issue) return yield* invalid(issue);
    }
    const safeWindow = receiptWindow(options);
    const scope = deliveryScope(identity, ir);
    const sourceId = hosted ? options.owner.sourceId : options.backend.sourceId;
    const contract = fingerprint([sourceId, ontologyDefinitionContractSignature(ir)]);
    // Pin each function independently. A substitution can block a pending
    // call, but must not strand a confirmed result before the next action.
    const binding = (name: string) => {
        if (!hosted || !Object.hasOwn(options.functions, name)) return;
        const fn = options.functions[name];
        const env =
            options.environments && Object.hasOwn(options.environments, name)
                ? options.environments[name]
                : undefined;
        return fingerprint(env ? [fn, env] : fn);
    };
    function install(source: Installation): Definition {
        const frozen = cloneDefinition(source);
        if ("kind" in frozen) return { contract, once: frozen };
        const functions: Record<string, string> = Object.create(null);
        for (const { request } of Object.values(frozen.actions)) {
            if (!hosted && request.kind === "atomic")
                throw new TypeError("Atomic edits require an installed action.");
            if (request.kind !== "call" || !hosted) continue;
            const version = binding(request.function);
            if (!version) throw new TypeError("Unbound function.");
            functions[request.function] = version;
        }
        return { contract, handlers: frozen, ...(Object.keys(functions).length && { functions }) };
    }
    const store: DeliveryStore = yield* deliveryStore(
        scope,
        projection?.receive,
        (lease) => resume(lease),
        projection?.owner
    );
    const cache = new Map<string, { definition: Definition; installed: Bound }>();
    function remember(key: string, definition: Definition) {
        const record = { definition, installed: bind(ir, definition) };
        if (cache.size >= 64) cache.clear();
        cache.set(key, record);
        return record;
    }
    const start: DeliveryRunner["start"] = (source, request) =>
        Effect.gen(function* () {
            const { id, parameters } = request;
            const user = yield* CurrentUser;
            if (hosted && user === undefined) return yield* invalid("Expected a delivery submitter.");
            if (!id.trim()) return yield* invalid("Choose a stable delivery id.");
            const prepared = yield* Effect.try({
                try: () => {
                    const definition = install(source);
                    const revision = fingerprint(definition);
                    const { installed } = cache.get(revision) ?? remember(revision, definition);
                    const message =
                        "rule" in installed
                            ? {
                                  actionType: installed.rule.actionType,
                                  parameters: installed.rule.parameters,
                                  wait: !!installed.gate,
                              }
                            : installed.start(parameters);
                    return { revision, definition, message, input: fingerprint([parameters, user]) };
                },
                catch: () => invalid("Invalid subscription or parameters."),
            });
            return yield* store.add(
                prepared.revision,
                prepared.definition,
                id,
                prepared.input,
                prepared.message,
                request.submission,
                user,
                request.at
            );
        });
    const installedFor = Effect.fnUntraced(function* (revision: string) {
        const saved = cache.get(revision);
        if (saved) return saved;
        const definition = yield* store.definition(revision);
        if (!definition || definition.contract !== contract || fingerprint(definition) !== revision) return;
        return yield* Effect.try(() => remember(revision, definition)).pipe(
            Effect.catch(() => Effect.succeed(undefined))
        );
    });
    const { invoke, finish, failed } = invoker(options, store, scope, contract, safeWindow);

    /** Resolve a receipt while holding its ownership fence. Only the recipient
     * authors a replacement. Scheduling and the receiver's local writes commit
     * in the same transaction. No caller can submit an internal message. */
    const receive = Effect.fnUntraced(function* (
        endpoint: Bound,
        prior: Run,
        run: Run,
        { values = run.values, expired = false, commit }: Receipt = {}
    ) {
        const fail = (failure: DeliveryState["failure"]) =>
            store.commitClaim(prior, { ...run, status: "failed", deadline: undefined, failure });
        const completed = {
            ...run,
            values: {},
            response: undefined,
            dispatch: undefined,
            attempt: 0,
            started: undefined,
            failure: undefined,
            deadline: undefined,
            status: "completed" as const,
        };
        if ("rule" in endpoint) {
            if (expired) return yield* fail("Timeout");
            if (endpoint.gate && !run.triggered) {
                return yield* store.commitClaim(
                    prior,
                    {
                        ...run,
                        triggered: true,
                        started: undefined,
                        attempt: 0,
                        failure: undefined,
                        status: "pending",
                        deadline: yield* Clock.currentTimeMillis,
                    },
                    { matched: true }
                );
            }
            const receiver = endpoint.rule.onResult;
            if (receiver) {
                if (!hosted || run.user === undefined) return yield* fail("Forbidden");
                // Checkpoint the external receipt before trying the local transaction.
                // A rejected receiver can retry without repeating the external call.
                if (!run.response)
                    return yield* store.commitClaim(prior, {
                        ...completed,
                        response: { result: values.$receipt },
                        status: "pending",
                        deadline: yield* Clock.currentTimeMillis,
                    });
                const backend = options.forUser(run.user).backend;
                if (backend.sourceId !== sourceId) return yield* fail("Forbidden");
                const action = dispatchAction(
                    backend,
                    {
                        id: fingerprint([scope, run.id, run.operation, "result"]),
                        name: receiver.actionType,
                        parameters: { ...receiver.parameters, result: run.response.result },
                    },
                    undefined,
                    options.owner,
                    options.guard?.(run.id)
                );
                commit = Effect.asVoid(action);
            }
            return yield* store.commitClaim(prior, completed, { commit });
        }
        const target = endpoint.actions.get(run.actionType)!;
        const handler = expired ? target.onTimeout : target.onResult;
        if (!handler) return yield* fail("Timeout");
        const output = yield* Effect.result(
            Effect.try(() => {
                const reply: PrivateReply = handler(values);
                return { ...reply, subscription: reply.subscription && endpoint.message(reply.subscription) };
            })
        );
        if (output._tag === "Failure") return yield* fail("InvalidResponse");
        const { subscription, result, metadata, errorCode } = output.success;
        if (errorCode !== undefined) {
            return yield* store.commitClaim(prior, {
                ...completed,
                status: "failed",
                failure: "ValidationFailed",
                errorCode,
            });
        }
        const changes = subscription
            ? {
                  ...completed,
                  status: "pending" as const,
                  operation: crypto.randomUUID(),
                  actionType: subscription.actionType,
                  metadata: subscription.metadata,
                  values: subscription.parameters,
                  deadline: yield* Clock.currentTimeMillis,
              }
            : { ...completed, metadata: metadata ?? run.metadata, result };
        return yield* store.commitClaim(prior, changes, {
            matched: !expired && target.request.kind === "waitFor" && !!target.request.query,
            commit,
        });
    });
    const resume = Effect.fn("Delivery.resume")(function* (claim: Claim) {
        const { run } = claim;
        if (!run.revision || !run.operation || !run.actionType)
            return yield* invalid(
                "Cannot resume an incompatible delivery. Drain pending subscriptions before upgrading."
            );
        const record = yield* installedFor(run.revision);
        if (!record) return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        const { installed, definition } = record;
        if (run.response) {
            if (!("rule" in installed) || !installed.rule.onResult)
                return yield* finish(run, "failed", "ContractChanged");
            const result = yield* Effect.result(
                store.withClaim(run, (prior) => receive(installed, prior, run))
            );
            if (result._tag === "Success") return result.success;
            if (!(result.failure instanceof BackendError)) return yield* result.failure;
            return yield* failed(run, result.failure);
        }
        const request =
            "rule" in installed
                ? (!run.triggered && installed.gate) || installed.request
                : installed.actions.get(run.actionType)?.request;
        if (!request) return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        if (
            (request.kind === "call" || request.kind === "stream") &&
            hosted &&
            (!definition.functions ||
                !Object.hasOwn(definition.functions, request.function) ||
                definition.functions[request.function] !== binding(request.function))
        )
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        const prepare = hosted && options.prepareAtomic;
        const handlers = definition.handlers;
        return yield* invoke(
            claim,
            request,
            (current, receipt) =>
                store.withClaim(current, (prior) => receive(installed, prior, current, receipt)),
            prepare && handlers ? (source) => prepare(run, handlers, source) : undefined
        );
    });
    const runner = { start, state: store.state };
    if (projection?.retired && !store.hasPending) return { store, runner };
    const session = yield* Scope.fork(yield* Effect.scope);
    yield* Effect.gen(function* () {
        if (owner) yield* store.observe(owner);
        yield* store.recover;
        yield* store.activate;
    }).pipe(
        Scope.provide(session),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(session, exit) : Effect.void))
    );
    return { runner, store };
});
