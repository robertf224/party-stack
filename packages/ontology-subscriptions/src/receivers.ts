import { type BackendError } from "@party-stack/ontology-backend";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { invoker, type DeliveryOptions, type HostedDeliveries, type Receipt } from "./invocation.js";
export type { HostedDeliveries } from "./invocation.js";
import {
    bindSubscriptions,
    cloneDefinition,
    type OntologyIR,
    type SubscriptionBindings,
} from "@party-stack/ontology-spec";
import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import {
    ontologyDefinitionContractSignature,
    type OntologyStorageError,
} from "@party-stack/ontology-storage";
import { Runtime, type RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Schema, Scope } from "effect";
import { sourceIssue, receiptWindow } from "./delivery.js";
import {
    invalid,
    type Definition,
    type DeliveryStore,
    type ContinuationOwner,
    type Receive,
    type Claim,
    deliveryStore,
    type Run,
    type DeliveryState,
} from "./deliveryStore.js";
import { fingerprint } from "./identity.js";
import { decodeDelivery, restoreSelection } from "./ledger.js";
import type { Submission } from "./events.js";
type Values = Record<string, unknown>;
type Plan = { definition: SubscriptionBindings; receivers: ReturnType<typeof bindSubscriptions> } & Pick<
    Definition,
    "functions"
>;
const capture = (values: Values, inputs: ReadonlySet<string>): Values =>
    Object.fromEntries(Object.entries(values).filter(([name]) => inputs.has(name)));

type Handler = Plan["receivers"][number];
export type ProjectReceipt = (
    select: Handler["receive"],
    values: Values,
    result: Handler["output"]
) => Effect.Effect<ReturnType<Handler["receive"]>, BackendError>;

export interface DeliveryRunner {
    readonly start: (
        program: SubscriptionBindings,
        request: {
            readonly id: string;
            readonly parameters: Values;
            readonly at?: number;
            readonly submission?: Submission;
        }
    ) => Effect.Effect<DeliveryState, BackendError | RuntimeError | OntologyStorageError>;
    readonly state: (id: string) => Effect.Effect<DeliveryState | undefined, BackendError>;
}

export const deliveryScope = (identity: string, ir: OntologyIR) => fingerprint([identity, ir.id]);

/** Each live subscription carries its own current instruction and saved inputs.
 * A caller can close this scope at any instruction and reopen from durable state. */
export const activateDeliveries = Effect.fn("Delivery.activate")(function* (
    options: DeliveryOptions | HostedDeliveries,
    projection?: {
        readonly project?: ProjectReceipt;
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
    const versions = (program: SubscriptionBindings) => {
        if (!hosted) return;
        const calls = program.bindings.flatMap(({ request: s }) => {
            if (s.kind !== "call") return [];
            const version = binding(s.function);
            if (!version) throw new TypeError("Unbound delivery function.");
            return [[s.function, version] as const];
        });
        return calls.length ? Object.fromEntries(calls) : undefined;
    };
    const revisionOf = ({ contract, program, functions }: Definition) =>
        fingerprint(functions ? [contract, program, functions] : [contract, program]);
    const store: DeliveryStore = yield* deliveryStore(
        scope,
        projection?.receive,
        (lease) => resume(lease),
        projection?.owner
    );
    const cache = new Map<string, Plan>();
    const start: DeliveryRunner["start"] = (program, request) =>
        Effect.gen(function* () {
            const { id, parameters } = request;
            const user = yield* CurrentUser;
            if (hosted && user === undefined) return yield* invalid("Expected a delivery submitter.");
            if (!id.trim()) return yield* invalid("Choose a stable run id.");
            const prepared = yield* Effect.try({
                try: () => {
                    const frozen = cloneDefinition(program);
                    const functions = versions(frozen);
                    const definition = { contract, program: frozen, ...(functions && { functions }) };
                    const revision = revisionOf(definition);
                    const plan = { definition: frozen, receivers: bindSubscriptions(ir, frozen), functions };
                    if (!hosted && plan.receivers.some((r) => r.request.kind === "atomic"))
                        throw new TypeError("Atomic edits need an installed action implementation.");
                    const schema = Schema.toEncoded(compileEffectStruct(ir, frozen.parameters));
                    const values = Schema.decodeUnknownSync(schema)(parameters, {
                        onExcessProperty: "error",
                    }) as Values;
                    return {
                        revision,
                        definition,
                        values,
                        input: fingerprint([values, user]),
                        plan,
                    };
                },
                catch: () => invalid("Invalid delivery program or parameters."),
            });
            const { revision, definition, values, input, plan } = prepared;
            if (cache.size >= 64) cache.clear();
            cache.set(revision, plan);
            return yield* store.add(
                revision,
                definition,
                id,
                input,
                capture(values, plan.receivers[0]!.captures),
                request.submission,
                user,
                request.at
            );
        });
    const planFor = Effect.fnUntraced(function* (key: string) {
        const plan = cache.get(key);
        if (plan) return plan;
        const definition = yield* store.definition(key);
        if (!definition || definition.contract !== contract || revisionOf(definition) !== key) return;
        const parsed = yield* Effect.result(
            Effect.try(() => {
                const program = decodeDelivery(ir, definition.program);
                return {
                    definition: program,
                    receivers: bindSubscriptions(ir, program),
                    functions: definition.functions,
                };
            })
        );
        if (parsed._tag === "Failure") return;
        if (cache.size >= 64) cache.clear();
        const restored = parsed.success;
        cache.set(key, restored);
        return restored;
    });

    const { invoke, finish } = invoker(options, store, scope, contract, safeWindow);
    // An invocation has exactly one receipt. The installed projection returns
    // its replacement, if any. Commit both with the private owner action.
    const deliver = Effect.fnUntraced(function* (
        plan: Plan,
        prior: Run,
        run: Run,
        { values = run.values, expired = false, rows, commit }: Receipt = {}
    ) {
        const reject = (failure: DeliveryState["failure"]) =>
            store.commitClaim(prior, { ...run, status: "failed", deadline: undefined, failure });
        const action = plan.receivers[run.step]!;
        const cursor = [...(run.selections ?? [])];
        const project = expired ? action.expired : rows ? action.each : action.receive;
        if (!project) return yield* reject("Timeout");
        const receipt = yield* projection?.project
            ? Effect.result(projection.project(project, values, action.output))
            : Effect.result(Effect.try(() => project(values)));
        if (receipt._tag === "Failure") return yield* reject("InvalidProgram");
        let { next, result } = receipt.success;
        if (rows && action.request.kind === "snapshot") {
            const first = rows[0]!;
            const after = yield* Effect.result(Effect.try(() => action.receive(values)));
            if (after._tag === "Failure") return yield* reject("InvalidProgram");
            const input = action.request.input.name;
            cursor.push({
                slot: run.step,
                count: rows.length,
                index: 0,
                key: first.key,
                captures: values,
                item: next,
                input,
                after: after.success,
            });
            values = { ...values, [input]: first.parameters };
        }
        // The worklist contains fully addressed messages. Finishing one
        // takes the nearest remaining row or the already-bound join.
        if (next < 0 && cursor.length) {
            const at = cursor.reduce(
                (last, c, i) => (c.index + 1 < c.count || c.after.next >= 0 ? i : last),
                0
            );
            const frame = cursor[at]!;
            cursor.length = at;
            values = frame.captures;
            const index = frame.index + 1;
            if (index < frame.count) {
                const row = yield* store.item({ id: run.id, step: frame.slot }, index);
                if (!row) return yield* reject("InvalidProgram");
                cursor.push({ ...frame, index, key: row.key });
                values = { ...values, [frame.input]: row.parameters };
                next = frame.item;
                result = undefined;
            } else ({ next, result } = frame.after);
        }
        return yield* store.commitClaim(
            prior,
            {
                ...run,
                values: next < 0 ? {} : capture(values, plan.receivers[next]!.captures),
                selections: cursor.length ? cursor : undefined,
                dispatch: undefined,
                batch: undefined,
                attempt: 0,
                started: undefined,
                failure: undefined,
                step: next < 0 ? plan.receivers.length : next,
                status: next < 0 ? "completed" : "pending",
                deadline: next < 0 ? undefined : yield* Clock.currentTimeMillis,
                result,
            },
            { matched: !expired && action.request.kind === "waitFor", commit, batch: rows }
        );
    });
    const resume = Effect.fn("Delivery.resume")(function* (claim: Claim) {
        let { run } = claim;
        const plan = yield* planFor(run.program);
        if (plan && run.batch) {
            const item = yield* store.item(run, run.batch.index);
            if (!item) return yield* finish(run, "failed", "InvalidProgram");
            const old = run;
            const migrated = yield* Effect.result(
                Effect.try(() => restoreSelection(old, item, plan.receivers))
            );
            if (migrated._tag === "Failure") return yield* finish(run, "failed", "InvalidProgram");
            run = migrated.success;
            claim = { ...claim, run };
        }
        const step = plan?.receivers[run.step]?.request;
        if (!plan || !step)
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        if (
            (step.kind === "call" || step.kind === "stream") &&
            hosted &&
            (!plan.functions ||
                !Object.hasOwn(plan.functions, step.function) ||
                plan.functions[step.function] !== binding(step.function))
        )
            return yield* finish(run, run.dispatch ? "uncertain" : "failed", "ContractChanged");
        const prepare = hosted && options.prepareAtomic;
        return yield* invoke(
            claim,
            step,
            (current, receipt) => store.withClaim(current, (prior) => deliver(plan, prior, current, receipt)),
            prepare ? (source) => prepare(run, plan.definition, source) : undefined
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
