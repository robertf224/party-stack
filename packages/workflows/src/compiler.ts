import {
    Type,
    prepareRecord,
    cloneDefinition,
    type compileRecord,
    inputPath,
    prepareInvocation,
    recordExpression,
    type Expression,
    type FieldDef,
    type Invocation,
    type ObjectEdit,
    type OntologyIR,
    type PrivateAction,
    type PrivateActions,
    type RecordExpression,
    type TypeDef,
} from "@party-stack/ontology-spec";
import {
    add,
    caseExpression,
    cast,
    elementAt,
    length,
    literal,
    lt,
} from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";

/** Build-time syntax only. The release contains a collection of private
 * actions and expression-valued subscriptions, with no control graph. */
export type DeliveryRequest =
    | { readonly kind: "if"; readonly condition: Expression }
    | { readonly kind: "fail"; readonly code: string }
    | { readonly kind: "forEach"; readonly source: Expression; readonly input: string }
    | Invocation
    | (Extract<Invocation, { kind: "snapshot" }> & { readonly input: string });

export interface Receiver {
    readonly request: DeliveryRequest;
    readonly save?: string;
    readonly each?: string;
    readonly after?: string;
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

const choose = (condition: Expression, result: Expression, fallback: Expression) =>
    caseExpression({ branches: [{ condition, result }], else: fallback });

function orderOf(plan: DeliveryPlan<unknown>) {
    const names = Object.keys(plan.receivers);
    if (!names.length || names.length > 256 || names.some((k) => !k.trim()))
        throw new TypeError("A workflow needs between 1 and 256 named receivers.");
    const order: string[] = [];
    const visiting = new Set<string>();
    const indices = new Map<string, number>();
    function visit(name?: string) {
        if (name === undefined) return;
        if (!Object.hasOwn(plan.receivers, name)) throw new TypeError("Unknown receiver " + name);
        if (visiting.has(name)) throw new TypeError("Recursive delivery " + name);
        if (indices.has(name)) return;
        indices.set(name, indices.size);
        visiting.add(name);
        const node = plan.receivers[name]!;
        visit(node.each);
        visit(node.after);
        visit(node.otherwise);
        visit(node.onTimeout);
        visiting.delete(name);
        order.push(name);
    }
    visit(plan.entry);
    if (indices.size !== names.length) throw new TypeError("Unreachable delivery receiver.");
    return { order: order.reverse(), indices };
}

const field = (name: string, type: TypeDef): FieldDef => ({ name, displayName: name, type });

interface Iteration {
    rows: FieldDef;
    index: FieldDef;
    item: FieldDef;
    /** Values to carry across item boundaries, including those used after the loop. */
    carry: Set<string>;
}

interface Operation {
    name: string;
    invocation: Invocation;
    request: ReturnType<typeof prepareInvocation>;
    before: FieldDef[];
    captures: Set<string>;
    dependencies: number[];
    parent?: string;
    loop?: Iteration;
    output?: ReturnType<typeof compileRecord>;
}

function invocation(request: DeliveryRequest): Invocation {
    if (request.kind === "if" || request.kind === "fail" || request.kind === "forEach")
        return { kind: "notify" };
    if (request.kind === "snapshot") return { kind: request.kind, query: request.query, key: request.key };
    return request;
}

// Walk validated expressions and object edits only. Literal values may
// themselves look like instructions and must never become dependencies.
function references(value: unknown, visit: (name: string) => Expression | undefined) {
    if (!value || typeof value !== "object") return;
    if ("kind" in value) {
        if (value.kind === "literal") return;
        if (value.kind === "inputReference") {
            const ref = value as Extract<Expression, { kind: "inputReference" }>;
            const next = visit(ref.value.name);
            if (next) Object.assign(ref, next);
            return;
        }
        if (value.kind === "updateObject" || value.kind === "deleteObject") {
            const edit = value as Extract<ObjectEdit, { kind: "updateObject" | "deleteObject" }>;
            visit(edit.value.object.name);
        }
    }
    for (const child of Object.values(value)) references(child, visit);
}

/** Lower a single row-local action to a normal list-valued argument. A
 * batch can only name one destination and has no control flow of its own. */
export function batchArguments(
    input: string,
    parameters: RecordExpression,
    source: Expression = inputPath(input)
): Expression {
    const body = cloneDefinition(parameters);
    references(body, (name) => (name === input ? { kind: "localReference", value: { name } } : undefined));
    return { kind: "map", value: { binding: input, source, body } };
}

/** Intersect incoming scopes before checking a shared tail. An input must
 * name the very same field on all paths, including timeout and empty arms. */
export function analyzeDelivery(ir: OntologyIR, plan: DeliveryPlan<unknown>) {
    const { indices, order } = orderOf(plan);
    const inputs = [...plan.parameters];
    if (new Set(inputs.map((f) => f.name)).size !== inputs.length || inputs.some((f) => !f.name.trim()))
        throw new TypeError("Choose distinct parameter names.");
    const declared = new Set(inputs.map((f) => f.name));
    for (const { request, save } of Object.values(plan.receivers)) {
        if ("input" in request) declared.add(request.input);
        if (save) declared.add(save);
    }
    const available = new Map([[plan.entry, inputs]]);
    const scopes = new Map<string, string | undefined>();
    const producers = new Map<FieldDef, number>();
    const operations: Operation[] = [];
    for (const name of order) {
        const index = indices.get(name)!;
        const node = plan.receivers[name]!;
        const { save, output } = node;
        if (node.request.kind === "fail" && (!node.request.code.trim() || node.after !== undefined || output))
            throw new TypeError("A domain rejection needs a code and must be terminal.");
        const before = available.get(name)!;
        const fields = [...before];
        const parent = scopes.get(name);
        if (
            save !== undefined &&
            (!save.trim() ||
                fields.some((f) => f.name === save) ||
                !["applyAction", "call", "snapshot"].includes(node.request.kind))
        )
            throw new TypeError("Invalid delivery binding.");
        if (node.otherwise !== undefined && node.request.kind !== "if")
            throw new TypeError("An otherwise branch requires a condition.");
        const iterating = "input" in node.request;
        if ((node.each !== undefined) !== iterating || (iterating && save !== undefined))
            throw new TypeError("A loop requires an item handler.");
        const source = invocation(node.request);
        const request = prepareInvocation(ir, fields, source, save);
        if (node.onTimeout && (request.kind !== "waitFor" || !request.query || !request.clock))
            throw new TypeError("A timeout handler requires a query deadline.");
        if (save) producers.set(fields.at(-1)!, index);
        const captures = new Set<string>();
        let loop: Iteration | undefined;
        function iteration(input: string, elementType: TypeDef): Iteration {
            const item = field(input, elementType);
            const rows = field(input + "_rows", Type.list({ elementType }));
            const ordinal = field(input + "_index", Type.integer({}));
            if (
                !input.trim() ||
                before.some((f) => f.name === input) ||
                declared.has(rows.name) ||
                declared.has(ordinal.name)
            )
                throw new TypeError("Invalid snapshot input.");
            producers.set(item, index);
            return { item, rows, index: ordinal, carry: new Set() };
        }
        switch (request.kind) {
            case "snapshot": {
                if (node.request.kind !== "snapshot") throw new TypeError("Missing snapshot input.");
                for (const f of request.query.inputs ?? []) captures.add(f.name);
                if (!("input" in node.request)) {
                    if (!save) throw new TypeError("A snapshot must supply a binding or an item handler.");
                    break;
                }
                if (request.key === undefined) throw new TypeError("Expected a unique snapshot key.");
                loop = iteration(node.request.input, request.item);
                break;
            }
            case "waitFor":
                for (const f of request.query?.inputs ?? []) captures.add(f.name);
                for (const f of request.clock?.inputs ?? []) captures.add(f);
                break;
            case "atomic":
                // Reauthorization needs every entry argument. Earlier private
                // receipts, however, should survive only if the edits read them.
                for (const f of inputs) captures.add(f.name);
                references(source, (name) => {
                    captures.add(name);
                    return undefined;
                });
                break;
            case "notify":
                if (node.request.kind === "forEach") {
                    const { evaluate, types } = prepareRecord(
                        ir,
                        fields,
                        recordExpression({ items: node.request.source })
                    );
                    for (const f of evaluate.inputs) captures.add(f);
                    const type = types.get("items");
                    const list = type && resolveType(ir, type);
                    if (!list || list.kind !== "list") throw new TypeError("Expected a list for iteration.");
                    loop = iteration(node.request.input, list.value.elementType);
                }
                if (node.request.kind === "if") {
                    const predicate = choose(node.request.condition, literal(true), literal(false));
                    const check = prepareRecord(ir, fields, recordExpression({ predicate })).evaluate;
                    for (const f of check.inputs) captures.add(f);
                }
                break;
            default:
                for (const f of request.parameters.inputs) captures.add(f);
        }
        const project = output && prepareRecord(ir, fields, output).evaluate;
        if (project && (parent || (node.after && (node.request.kind !== "if" || node.otherwise))))
            throw new TypeError("A nonterminal receiver cannot return a result.");
        for (const input of project?.inputs ?? []) {
            if (input !== save) captures.add(input);
            loop?.carry.add(input);
        }
        const edge = (target: string | undefined, supplied = fields, scope = parent) => {
            if (target === undefined) return;
            if (scopes.has(target) && scopes.get(target) !== scope)
                throw new TypeError("A receipt cannot transfer between item scopes.");
            scopes.set(target, scope);
            const prev = available.get(target);
            available.set(target, prev ? prev.filter((f) => supplied.includes(f)) : supplied);
        };
        edge(node.after);
        edge(node.otherwise);
        edge(node.onTimeout, before);
        if (loop) edge(node.each, [...fields, loop.item], name);
        operations[index] = {
            name,
            invocation: source,
            request,
            before,
            captures,
            parent,
            loop,
            output: project,
            dependencies: before
                .filter((f) => captures.has(f.name) && producers.has(f))
                .map((f) => producers.get(f)!),
        };
    }
    // Propagate required inputs backwards once. A loop carries outer
    // values across each item, but never captures results from a prior item.
    for (const name of order.reverse()) {
        const node = plan.receivers[name]!;
        const op = operations[indices.get(name)!]!;
        for (const target of [node.after, node.otherwise, node.onTimeout, node.each]) {
            if (!target) continue;
            for (const name of operations[indices.get(target)!]!.captures) {
                if (name === node.save || name === op.loop?.item.name) continue;
                op.captures.add(name);
                op.loop?.carry.add(name);
            }
        }
    }
    return operations;
}

/** Lower each lexical construct to ordinary private actions. The response
 * chooses a complete message. All data needed by a later invocation travels
 * through its declared parameters, including every open iteration. */
export function compileWorkflow(ir: OntologyIR, plan: DeliveryPlan<unknown>): PrivateActions {
    const operations = analyzeDelivery(ir, plan);
    const steps = operations.length;
    const actions = new Map(
        operations.map((op, step) => {
            const req = op.invocation;
            const label =
                req.kind === "applyAction" || req.kind === "applyActions"
                    ? req.action
                    : req.kind === "call"
                      ? req.function
                      : req.kind;
            return [op.name, { op, actionType: label + "_" + step, step }];
        })
    );

    // A nested action has ordinary typed inputs for the current item and
    // each enclosing collection. No address or cursor is inferred on resume.
    const required = new Map<string, { name: string; exit: boolean; fields: FieldDef[] }>();
    function address(name: string, overrides?: Record<string, Expression>, exit = false) {
        const { op, actionType, step } = actions.get(name)!;
        const target = exit ? "skip_" + step : actionType;
        const needed = new Set(exit ? op.output?.inputs : op.captures);
        const extra: FieldDef[] = [];
        for (let scope = op.parent; scope;) {
            const parent = actions.get(scope)!.op;
            const { rows, index, carry } = parent.loop!;
            for (const name of carry) needed.add(name);
            extra.push(rows, index);
            scope = parent.parent;
        }
        const fields = [...op.before.filter((f) => needed.has(f.name)), ...extra];
        required.set(target, { name, exit, fields });
        const args = fields.map(
            ({ name }) =>
                [
                    name,
                    overrides && Object.hasOwn(overrides, name) ? overrides[name]! : inputPath(name),
                ] as const
        );
        return recordExpression({
            subscription: recordExpression({
                actionType: literal(target),
                parameters: recordExpression(Object.fromEntries(args)),
            }),
        });
    }

    // Inline decisions in the preceding receipt (or start). Bound copying
    // at diamond joins and deep chains. An empty first arm still needs an
    // acknowledgement so an item can advance or a run can finish.
    function submit(
        name: string,
        overrides?: Record<string, Expression>,
        mustDispatch = false,
        budget = { remaining: 16 }
    ): Expression {
        const node = plan.receivers[name]!;
        if (node.request.kind !== "if" || budget.remaining === 0) return address(name, overrides);
        budget.remaining--;
        const resume = (target?: string): Expression => {
            if (target) return submit(target, overrides, mustDispatch, budget);
            return mustDispatch ? address(name, overrides, true) : finish(name);
        };
        const condition = cloneDefinition(node.request.condition);
        if (overrides)
            references(condition, (field) =>
                Object.hasOwn(overrides, field) ? overrides[field] : undefined
            );
        return choose(condition, resume(node.after), resume(node.otherwise));
    }

    function finish(name: string): Expression {
        const { request } = plan.receivers[name]!;
        if (request.kind === "fail") return recordExpression({ errorCode: literal(request.code) });
        const parent = actions.get(name)!.op.parent;
        if (parent) return iterate(parent, false);
        const output = plan.receivers[name]!.output;
        return recordExpression({
            metadata: literal({ step: steps, steps }),
            ...(output && { result: output }),
        });
    }

    // CASE short-circuits before an out-of-bounds array access. The body
    // receives a fresh item scope, and the exit forgets its local inputs.
    function iterate(name: string, initial: boolean): Expression {
        const node = plan.receivers[name]!;
        const { rows, index, item } = actions.get(name)!.op.loop!;
        const all = initial && node.request.kind === "forEach" ? node.request.source : inputPath(rows.name);
        const ordinal = cast(initial ? literal(0) : add(inputPath(index.name), literal(1)), "integer");
        return choose(
            lt(ordinal, length(all)),
            submit(
                node.each!,
                {
                    [rows.name]: all,
                    [item.name]: elementAt(all, ordinal),
                    [index.name]: ordinal,
                },
                true
            ),
            node.after ? submit(node.after) : finish(name)
        );
    }

    const start = submit(plan.entry, undefined, true);
    const compiled: [string, PrivateAction][] = [];
    // Each projection discovers more reachable private action names.
    for (const [actionType, { name, exit, fields }] of required) {
        const { op, step } = actions.get(name)!;
        const node = plan.receivers[name]!;
        const resume = (target?: string) => (target ? submit(target) : finish(name));
        const onResult = exit
            ? finish(name)
            : op.loop
              ? iterate(name, true)
              : node.request.kind === "if"
                ? choose(node.request.condition, resume(node.after), resume(node.otherwise))
                : resume(node.after);
        const save = node.request.kind === "forEach" ? undefined : (op.loop?.rows.name ?? node.save);
        compiled.push([
            actionType,
            {
                parameters: fields,
                request: op.invocation,
                onResult,
                metadata: { step, steps },
                ...(save !== undefined && { save }),
                ...(node.onTimeout && { onTimeout: submit(node.onTimeout) }),
            },
        ]);
    }
    return { parameters: plan.parameters, start, actions: Object.fromEntries(compiled) };
}
