import { Temporal } from "temporal-polyfill";
import { actionParameters, analyzeRows, checkArguments } from "./invocations.js";
import { validateTransaction } from "./ir/validate.js";
import { planTemporalQuery } from "./query/temporal.js";
import { analyzeQueryDocument } from "./query/validate.js";
import { analyzeRecord, compileRecord, recordExpression, type RecordExpression } from "./records.js";
import { resolveType } from "./utils/types.js";
import type {
    ActionLogicStep,
    ActionTypeDef,
    Expression,
    FieldDef,
    OntologyIR,
    QueryDocument,
} from "./ir/index.js";

/** One durable delivery per installed subscription. On success, the receiver
 * may replace its handle in the very same transaction as recording the result.
 * An absent receiver retires the subscription. A timeout is a separate edge:
 * it cannot consume a result that never arrived. */
export type DeliveryRequest =
    | { readonly kind: "if"; readonly condition: Expression }
    | { readonly kind: "atomic"; readonly logic: readonly ActionLogicStep[] }
    | {
          readonly kind: "applyAction";
          readonly action: string;
          readonly parameters: RecordExpression;
      }
    | { readonly kind: "call"; readonly function: string; readonly parameters: RecordExpression }
    | {
          readonly kind: "stream";
          readonly function: string;
          readonly parameters: RecordExpression;
          readonly batchSize?: number;
          readonly flushMs?: number;
      }
    | { readonly kind: "sleep"; readonly milliseconds: Expression }
    | { readonly kind: "sleepUntil"; readonly timestamp: Expression }
    | { readonly kind: "waitFor"; readonly query: QueryDocument; readonly timeoutMs?: number }
    | {
          readonly kind: "forEach";
          readonly query: QueryDocument;
          readonly key: string;
          readonly action: string;
      };

export interface Receiver {
    readonly request: DeliveryRequest;
    readonly save?: string;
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

function analyzeRequest(ir: OntologyIR, fields: FieldDef[], step: DeliveryRequest, save?: string) {
    switch (step.kind) {
        case "if": {
            const { types, evaluate } = projection(ir, fields, recordExpression({ value: step.condition }));
            const type = types.get("value");
            if (!type || resolveType(ir, type).kind !== "boolean")
                throw new TypeError("Expected a boolean condition.");
            return {
                kind: step.kind,
                test: (values: Record<string, unknown>) => {
                    const result = evaluate(values).value;
                    if (typeof result !== "boolean") throw new TypeError("Expected a boolean condition.");
                    return result;
                },
            };
        }
        case "atomic": {
            if (!step.logic.length) throw new TypeError("An atomic block needs at least one edit.");
            const action: ActionTypeDef = {
                name: "atomic",
                displayName: "Atomic",
                parameters: [...fields],
                logic: [...step.logic],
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
        case "stream":
        case "call": {
            const fn = ir.functions.find((f) => f.name === step.function);
            if (!fn) throw new TypeError("Unknown delivery function " + step.function + ".");
            const type = resolveType(ir, fn.returnType);
            if (step.kind === "call" && type.kind === "stream")
                throw new TypeError("A delivery cannot checkpoint a function stream.");
            const { types, evaluate } = projection(ir, fields, step.parameters);
            checkArguments(ir, fn.parameters, types);
            if (step.kind === "stream") {
                if (type.kind !== "stream") throw new TypeError("Use a streaming function.");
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
                    kind: step.kind,
                    function: fn.name,
                    parameters: evaluate,
                    batchSize,
                    flushMs,
                    item: type.value.elementType,
                };
            }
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
        case "forEach": {
            const { query, name } = read(ir, fields, step.query);
            const action = actionParameters(ir, step.action);
            const { keyType } = analyzeRows(ir, query, step.key, action.parameters);
            return {
                kind: step.kind,
                query,
                name,
                key: step.key,
                keyType,
                action: action.name,
                parameters: action.parameters.map((p) => p.name),
            };
        }
        default:
            throw new TypeError("Unknown delivery request.");
    }
}

/** Reject dangling, recursive or unreachable handlers, ambiguous inputs
 * after a join, and references to results on a different path. Build and
 * receipt recovery use this same validation and compilation. */
export function analyzeDelivery(ir: OntologyIR, plan: DeliveryPlan<unknown>) {
    const names = Object.keys(plan.receivers);
    if (!names.length || names.length > 256 || names.some((k) => !k.trim()))
        throw new TypeError("A delivery needs between 1 and 256 named receivers.");
    const inputs = [...plan.parameters];
    if (new Set(inputs.map((f) => f.name)).size !== inputs.length || inputs.some((f) => !f.name.trim()))
        throw new TypeError("Choose distinct parameter names.");
    type Checked = {
        request: ReturnType<typeof analyzeRequest>;
        then?: number;
        otherwise?: number;
        timeout?: number;
        output?: ReturnType<typeof compileRecord>;
    };
    // Keep receipt indices in depth-first order, independent of object key
    // order. Validation needs a different order so every predecessor has
    // supplied its bindings before we check a join.
    const indices = new Map<string, number>();
    const visiting = new Set<string>();
    const order: string[] = [];
    function visit(name: string) {
        if (!Object.hasOwn(plan.receivers, name)) throw new TypeError("Unknown receiver " + name);
        if (visiting.has(name)) throw new TypeError("Recursive delivery " + name);
        if (indices.has(name)) return;
        indices.set(name, indices.size);
        visiting.add(name);
        const node = plan.receivers[name]!;
        if (node.then !== undefined) visit(node.then);
        if (node.otherwise !== undefined) visit(node.otherwise);
        if (node.onTimeout !== undefined) visit(node.onTimeout);
        visiting.delete(name);
        order.push(name);
    }
    visit(plan.entry);
    if (indices.size !== names.length) throw new TypeError("Unreachable delivery receiver.");
    const receivers: Checked[] = [];
    const available = new Map([[plan.entry, inputs]]);
    function edge(name: string, fields: FieldDef[]) {
        const prev = available.get(name);
        // Identity deliberately tests that the binding came from the same
        // dominating node, not just a same-named save on a different path.
        if (prev) {
            const incoming = new Set(fields);
            available.set(
                name,
                prev.filter((field) => incoming.has(field))
            );
        } else available.set(name, fields);
        return indices.get(name)!;
    }
    for (const name of order.reverse()) {
        const node = plan.receivers[name]!;
        const before = available.get(name)!;
        const fields = [...before];
        if (
            node.save !== undefined &&
            (!node.save.trim() ||
                fields.some((i) => i.name === node.save) ||
                !["applyAction", "call"].includes(node.request.kind))
        )
            throw new TypeError("Invalid delivery binding.");
        const request = analyzeRequest(ir, fields, node.request, node.save);
        const receiver: Checked = { request };
        if (node.then !== undefined) receiver.then = edge(node.then, fields);
        if (node.otherwise !== undefined) {
            if (request.kind !== "if") throw new TypeError("An otherwise branch requires a condition.");
            receiver.otherwise = edge(node.otherwise, fields);
        }
        if (node.output) {
            if (node.then !== undefined && (request.kind !== "if" || node.otherwise !== undefined))
                throw new TypeError("A nonterminal receiver cannot return a result.");
            receiver.output = projection(ir, fields, node.output).evaluate;
        }
        if (node.onTimeout !== undefined) {
            if (request.kind !== "waitFor" || request.timeoutMs === undefined)
                throw new TypeError("A timeout handler requires a query deadline.");
            receiver.timeout = edge(node.onTimeout, before);
        }
        receivers[indices.get(name)!] = receiver;
    }
    return receivers;
}
