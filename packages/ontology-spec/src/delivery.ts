import { Temporal } from "temporal-polyfill";
import { actionParameters, analyzeFields, analyzeRows, checkArguments } from "./invocations.js";
import { validateTransaction } from "./ir/validate.js";
import { literal, caseExpression } from "./query/ir.js";
import { planTemporalQuery } from "./query/temporal.js";
import { analyzeQueryDocument } from "./query/validate.js";
import { analyzeRecord, compileRecord, recordExpression, type RecordExpression } from "./records.js";
import { resolveType } from "./utils/types.js";
import type {
    AtomicProgram,
    ActionTypeDef,
    Expression,
    FieldDef,
    OntologyIR,
    QueryDocument,
    TypeDef,
} from "./ir/index.js";

/** One durable delivery per installed subscription. On success, the receiver
 * may replace its handle in the very same transaction as recording the result.
 * An absent receiver retires the subscription. A timeout is a separate edge:
 * it cannot consume a result that never arrived. */
export type DeliveryRequest = { readonly kind: "if"; readonly condition: Expression } | Invocation;

export type Invocation =
    | { readonly kind: "notify" }
    | AtomicProgram
    | {
          readonly kind: "applyAction";
          readonly action: string;
          readonly parameters: RecordExpression;
      }
    | {
          readonly kind: "call";
          readonly function: string;
          readonly parameters: RecordExpression;
          readonly batchSize?: number;
          readonly flushMs?: number;
      }
    | { readonly kind: "sleep"; readonly milliseconds: Expression }
    | { readonly kind: "sleepUntil"; readonly timestamp: Expression }
    | { readonly kind: "waitFor"; readonly query: QueryDocument; readonly timeoutMs?: number }
    | {
          readonly kind: "snapshot";
          readonly query: QueryDocument;
          readonly key: string;
          readonly input: string;
      };

export interface Receiver {
    readonly request: DeliveryRequest;
    readonly save?: string;
    readonly each?: string;
    readonly then?: string;
    readonly otherwise?: string;
    readonly onTimeout?: string;
    readonly output?: RecordExpression;
}

export interface DeliveryPlan<P = Record<string, unknown>> {
    readonly parameters: readonly FieldDef[];
    readonly entry: string;
    readonly receivers: Readonly<Record<string, Receiver>>;
    readonly __input?: P;
}
function validateDelay(value: unknown) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw new TypeError("Sleep requires non-negative whole milliseconds.");
    return value;
}

function projection(ir: OntologyIR, fields: FieldDef[], expr: RecordExpression) {
    const { issues, types } = analyzeRecord(ir, fields, expr);
    if (issues.length) throw new TypeError("Invalid delivery expression. " + issues[0]!.message);
    return { evaluate: compileRecord(expr), types };
}

function read(ir: OntologyIR, fields: FieldDef[], query: QueryDocument) {
    const root = query.select[0];
    if (
        query.inputs?.length ||
        query.select.length !== 1 ||
        root?.kind !== "sub" ||
        root.value.cardinality !== "many" ||
        root.value.query.accuracy === "approximate"
    )
        throw new TypeError(
            "Use a single exact many-row delivery query over parameters and earlier results."
        );
    const inputs = new Set<string>();
    const snapshot = planTemporalQuery(query)?.snapshot(0) ?? query;
    const { issues } = analyzeQueryDocument(ir, snapshot, {
        inputs: fields,
        onInput: (name) => inputs.add(name),
    });
    if (issues.length) throw new TypeError("Invalid delivery query. " + issues[0]!.message);
    return {
        name: root.value.name,
        query: inputs.size ? { ...query, inputs: fields.filter((field) => inputs.has(field.name)) } : query,
    };
}

function analyzeRequest(ir: OntologyIR, fields: FieldDef[], step: Invocation, save?: string) {
    switch (step.kind) {
        case "notify":
            return step;
        case "atomic": {
            if (!step.edits.length) throw new TypeError("An atomic block needs at least one edit.");
            const action: ActionTypeDef = {
                name: "atomic",
                displayName: "Atomic",
                parameters: [...fields],
                program: step,
            };
            const errors = validateTransaction(ir, action);
            if (errors.length) throw new TypeError("Invalid atomic block. " + errors[0]!.message);
            return { kind: "atomic" as const, action };
        }
        case "applyAction": {
            const action = actionParameters(ir, step.action);
            const { types, evaluate } = projection(ir, fields, step.parameters);
            checkArguments(ir, action.parameters, types);
            const name = save;
            if (action.returnType && name) fields.push({ name, displayName: name, type: action.returnType });
            if (name && !action.returnType) throw new TypeError("Cannot bind a void action result.");
            return {
                kind: "applyAction" as const,
                action: action.name,
                parameters: evaluate,
                result: action.returnType ? name : undefined,
            };
        }
        case "call": {
            const fn = ir.functions.find((f) => f.name === step.function);
            if (!fn) throw new TypeError("Unknown delivery function " + step.function + ".");
            const type = resolveType(ir, fn.returnType);
            if (save !== undefined && type.kind === "stream")
                throw new TypeError("A delivery cannot checkpoint a function stream.");
            const { types, evaluate } = projection(ir, fields, step.parameters);
            checkArguments(ir, fn.parameters, types);
            if (type.kind === "stream") {
                const { batchSize = 32, flushMs = 32 } = step;
                if (
                    !Number.isSafeInteger(batchSize) ||
                    batchSize < 1 ||
                    batchSize > 256 ||
                    !Number.isSafeInteger(flushMs) ||
                    flushMs < 1 ||
                    flushMs > 1000
                )
                    throw new TypeError(
                        "Provide a stream batch of 1–256 items and a 1–1000 ms flush interval."
                    );
                return {
                    kind: "stream" as const,
                    function: fn.name,
                    parameters: evaluate,
                    batchSize,
                    flushMs,
                    item: type.value.elementType,
                };
            }
            if (step.batchSize !== undefined || step.flushMs !== undefined)
                throw new TypeError("Batch settings require a streaming function.");
            const name = save;
            if (name) fields.push({ name, displayName: name, type: fn.returnType });
            return { kind: step.kind, function: fn.name, parameters: evaluate, result: name };
        }
        case "sleep":
        case "sleepUntil": {
            const relative = step.kind === "sleep";
            const value = relative ? step.milliseconds : step.timestamp;
            const { types, evaluate } = projection(ir, fields, recordExpression({ value }));
            const type = types.get("value");
            const kind = type && resolveType(ir, type).kind;
            if (relative ? !["integer", "float", "double"].includes(kind ?? "") : kind !== "timestamp")
                throw new TypeError(
                    relative ? "Sleep requires milliseconds." : "SleepUntil requires a timestamp."
                );
            if (relative && value.kind === "literal") validateDelay(value.value.value);
            return {
                kind: "sleep" as const,
                inputs: evaluate.inputs,
                deadline: (args: Record<string, unknown>, started: number) => {
                    const result = evaluate(args).value;
                    if (relative) {
                        const at = validateDelay(started + validateDelay(result));
                        // Restrict all wakes to the range expressible by a timestamp.
                        return Temporal.Instant.fromEpochMilliseconds(at).epochMilliseconds;
                    }
                    if (!(result instanceof Temporal.Instant)) throw new TypeError("Expected a timestamp.");
                    return result.round({ smallestUnit: "millisecond", roundingMode: "ceil" })
                        .epochMilliseconds;
                },
            };
        }
        case "waitFor": {
            const { timeoutMs } = step;
            if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))
                throw new TypeError("A delivery timeout must be positive milliseconds.");
            return { kind: step.kind, ...read(ir, fields, step.query), timeoutMs };
        }
        case "snapshot": {
            if (!step.input.trim() || fields.some((f) => f.name === step.input))
                throw new TypeError("Invalid snapshot input.");
            const { query, name } = read(ir, fields, step.query);
            const { fields: columns } = analyzeFields(ir, query);
            const members = Array.from(columns, ([name, type]) => {
                if (!type) throw new TypeError("Missing column type for " + name);
                return { name, displayName: name, type };
            });
            const { keyType } = analyzeRows(ir, query, step.key, members);
            const input: FieldDef = {
                name: step.input,
                displayName: step.input,
                type: { kind: "struct", value: { fields: members } },
            };
            return {
                kind: step.kind,
                query,
                name,
                key: step.key,
                keyType,
                input,
                parameters: [...columns.keys()],
            };
        }
        default:
            throw new TypeError("Unknown delivery request.");
    }
}

/** A private action installs one invocation. Its receipt projects either
 * another binding or a final result. No program counter, workflow operator
 * or imperative branch travels with a subscription. */
export interface InvocationBinding {
    readonly request: Invocation;
    readonly save?: string;
    readonly receive: Expression;
    readonly each?: Expression;
    readonly expired?: Expression;
    readonly output?: RecordExpression;
}
export interface SubscriptionBindings {
    readonly parameters: readonly FieldDef[];
    readonly bindings: readonly InvocationBinding[];
}

function lowerSubscriptions(plan: DeliveryPlan<unknown>): SubscriptionBindings {
    const names = Object.keys(plan.receivers);
    if (!names.length || names.length > 256 || names.some((k) => !k.trim()))
        throw new TypeError("A delivery needs between 1 and 256 named receivers.");
    // Preserve existing dispatch keys across recompiles and upgrades. A shared
    // join is lowered only once even for many successive conditionals.
    const indices = new Map<string, number>();
    const bindings: InvocationBinding[] = [];
    function visit(name?: string): Expression {
        if (name === undefined) return literal(-1);
        if (!Object.hasOwn(plan.receivers, name)) throw new TypeError("Unknown receiver " + name);
        const seen = indices.get(name);
        if (seen !== undefined) {
            if (!bindings[seen]) throw new TypeError("Recursive delivery " + name);
            return literal(seen);
        }
        const index = indices.size;
        indices.set(name, index);
        const { request, then, each, otherwise, onTimeout, save, output } = plan.receivers[name]!;
        if (otherwise !== undefined && request.kind !== "if")
            throw new TypeError("An otherwise branch requires a condition.");
        const items = each !== undefined ? visit(each) : undefined;
        const target = visit(then);
        const receive =
            request.kind === "if"
                ? caseExpression({
                      branches: [{ condition: request.condition, result: target }],
                      else: visit(otherwise),
                  })
                : target;
        bindings[index] = {
            request: request.kind === "if" ? { kind: "notify" } : request,
            receive,
            ...(save !== undefined && { save }),
            ...(output && { output }),
            ...(items && { each: items }),
            ...(onTimeout !== undefined && { expired: visit(onTimeout) }),
        };
        return literal(index);
    }
    visit(plan.entry);
    if (indices.size !== names.length) throw new TypeError("Unreachable delivery receiver.");
    return { parameters: plan.parameters, bindings };
}

export function compileSubscriptions(ir: OntologyIR, plan: DeliveryPlan<unknown>): SubscriptionBindings {
    const result = lowerSubscriptions(plan);
    bindSubscriptions(ir, result);
    return result;
}

export const analyzeDelivery = (ir: OntologyIR, plan: DeliveryPlan<unknown>) =>
    bindSubscriptions(ir, lowerSubscriptions(plan));

/** Only literal installation slots are authority. A condition can select
 * between declared targets, never turn a caller-supplied number into one. */
function destinations(expression: Expression, size: number, depth = 0): number[] {
    if (depth > 32) throw new TypeError("Receipt expression exceeds its budget.");
    if (expression.kind === "case") {
        const { branches, else: fallback } = expression.value;
        return [...branches.map((b) => b.result), fallback].flatMap((e) => destinations(e, size, depth + 1));
    }
    if (expression.kind !== "literal") throw new TypeError("Expected a literal receipt target.");
    const index = expression.value.value;
    if (typeof index !== "number" || !Number.isInteger(index) || index < -1 || index >= size)
        throw new TypeError("Unknown receiver.");
    return [index];
}

/** Verify untrusted artifacts before use. All inputs of a receipt must
 * dominate it on every path, including timeout and empty branches. */
export function bindSubscriptions(
    ir: OntologyIR,
    { parameters, bindings }: SubscriptionBindings,
    onTerminal?: (types: ReadonlyMap<string, TypeDef | undefined> | undefined) => void
) {
    if (!bindings.length || bindings.length > 256) throw new TypeError("Invalid number of subscriptions.");
    const inputs = [...parameters];
    if (new Set(inputs.map((f) => f.name)).size !== inputs.length || inputs.some((f) => !f.name.trim()))
        throw new TypeError("Choose distinct parameter names.");
    const visiting = new Set<number>(),
        visited = new Set<number>();
    const order: number[] = [];
    function visit(index: number) {
        if (index === -1 || visited.has(index)) return;
        if (visiting.has(index)) throw new TypeError("Recursive delivery " + index);
        visiting.add(index);
        const binding = bindings[index]!;
        for (const expr of [binding.receive, binding.expired, binding.each]) {
            if (expr) destinations(expr, bindings.length).forEach(visit);
        }
        visiting.delete(index);
        visited.add(index);
        order.push(index);
    }
    visit(0);
    if (visited.size !== bindings.length) throw new TypeError("Unreachable delivery receiver.");
    type Values = Record<string, unknown>;
    type Handler = ((input: Values) => { next: number; result?: Values }) & {
        readonly selection: Expression;
        readonly fields: readonly FieldDef[];
        readonly targets: readonly number[];
    };
    const actions: {
        request: ReturnType<typeof analyzeRequest>;
        /** Capture only values reachable from this receipt. A reference to
         * a key in another arm is rejected before this analysis. */
        captures: Set<string>;
        /** Producers of values read by this request, including item inputs. */
        dependencies: readonly number[];
        receive: Handler;
        each?: Handler;
        expired?: Handler;
        output?: ReturnType<typeof compileRecord>;
    }[] = [];
    const available = new Map([[0, inputs]]);
    const scopes = new Map([[0, -1]]);
    const producers = new Map<FieldDef, number>();

    for (const index of order.reverse()) {
        const binding = bindings[index]!;
        const before = available.get(index)!;
        const fields = [...before];
        const { save, expired, output } = binding;
        if (
            save !== undefined &&
            (!save.trim() ||
                fields.some((i) => i.name === save) ||
                !["applyAction", "call"].includes(binding.request.kind))
        )
            throw new TypeError("Invalid delivery binding.");
        const request = analyzeRequest(ir, fields, binding.request, save);
        if (expired && (request.kind !== "waitFor" || request.timeoutMs === undefined))
            throw new TypeError("A timeout handler requires a query deadline.");
        if (binding.each && (binding.each.kind !== "literal" || binding.each.value.value === -1))
            throw new TypeError("Expected a nonempty snapshot handler.");
        if (Boolean(binding.each) !== (request.kind === "snapshot"))
            throw new TypeError("A snapshot requires an item handler.");

        const captures = new Set<string>();
        switch (request.kind) {
            case "snapshot":
                producers.set(request.input, index);
                for (const f of request.query.inputs ?? []) captures.add(f.name);
                break;
            case "waitFor":
                for (const f of request.query.inputs ?? []) captures.add(f.name);
                break;
            case "atomic":
                // Reauthorization re-resolves the original bound arguments.
                for (const f of before) captures.add(f.name);
                break;
            case "notify":
                break;
            case "sleep":
                for (const name of request.inputs) captures.add(name);
                break;
            default:
                for (const name of request.parameters.inputs) captures.add(name);
        }
        if (save) producers.set(fields.at(-1)!, index);
        const projected = output ? projection(ir, fields, output) : undefined;
        const project = projected?.evaluate;
        const handler = (expr: Expression, supplied = fields, scope = scopes.get(index)!): Handler => {
            const targets = destinations(expr, bindings.length);
            // Returning from an item only rejoins its enclosing selection.
            if (scope === -1 && targets.includes(-1)) onTerminal?.(projected?.types);
            const select = projection(ir, fields, recordExpression({ next: expr })).evaluate;
            for (const name of select.inputs) captures.add(name);
            for (const target of targets) {
                if (target === -1) continue;
                if (scopes.has(target) && scopes.get(target) !== scope)
                    throw new TypeError("A receipt cannot transfer between item scopes.");
                scopes.set(target, scope);
                const prev = available.get(target);
                // Preserve the identity of the dominating binding, not just its name.
                available.set(target, prev ? prev.filter((f) => supplied.includes(f)) : supplied);
            }
            return Object.assign(
                (values: Values) => {
                    const next = select(values).next as number;
                    return next < 0 && project ? { next, result: project(values) } : { next };
                },
                { selection: expr, fields, targets }
            );
        };
        if (project && !destinations(binding.receive, bindings.length).includes(-1))
            throw new TypeError("A nonterminal receiver cannot return a result.");
        for (const name of project?.inputs ?? []) if (name !== save) captures.add(name);
        const receive = handler(binding.receive);
        const each =
            binding.each && request.kind === "snapshot"
                ? handler(binding.each, [...fields, request.input], index)
                : undefined;
        const onExpiry = expired && handler(expired);
        if (save) captures.delete(save);
        const dependencies = before
            .filter((f) => captures.has(f.name) && producers.has(f))
            .map((f) => producers.get(f)!);
        actions[index] = {
            request,
            captures,
            dependencies,
            receive,
            each,
            expired: onExpiry,
            output: project,
        };
    }
    // Propagate liveness backwards across shared tails. A local receipt
    // result and each row exist only after their producer completes.
    for (const i of order.reverse()) {
        const b = bindings[i]!;
        const action = actions[i]!;
        for (const expr of [b.receive, b.expired, b.each]) {
            if (!expr) continue;
            for (const next of destinations(expr, bindings.length)) {
                if (next < 0) continue;
                for (const field of actions[next]!.captures)
                    if (field !== b.save && !(b.request.kind === "snapshot" && field === b.request.input))
                        action.captures.add(field);
            }
        }
    }
    return actions;
}
