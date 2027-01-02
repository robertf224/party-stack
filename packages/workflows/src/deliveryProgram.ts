import {
    actionParameters,
    inferredKey,
    cloneDefinition,
    type ObjectEdit,
    type FieldDef,
    type OntologyIR,
    type OntologyDefinition,
} from "@party-stack/ontology-spec";
import {
    atomicProgram,
    caseArgs,
    createFor,
    updateObject,
    deleteObject,
    type ObjectParameter,
} from "@party-stack/ontology-spec/program";
import {
    compileQuery,
    inputReferences,
    isTypedQuery,
    lower,
    projectRecord,
    queryBuilder,
    type QueryBuilder,
    type TypedQuery,
    type Operand,
    type Expr,
    type Ref,
} from "@party-stack/ontology-spec/query";
import { resolveType } from "@party-stack/ontology-spec/utils";
import {
    batchArguments,
    analyzeDelivery,
    type DeliveryPlan,
    type DeliveryRequest,
    type Receiver,
} from "./compiler.js";
import type { TypedOntology, Value } from "@party-stack/ontology-spec/author";
import type { timestamp } from "@party-stack/ontology-spec/values";

type Actions<O extends OntologyDefinition> = O["actionTypes"];
type Functions<O extends OntologyDefinition> = O["functions"];
type Args<P> = { [K in keyof P]: Operand<P[K], "row"> };
type Result<A> = A extends { returnType: infer T } ? (T extends void ? void : Ref<T>) : void;
type Parameters<F extends Record<string, Value>> = { [K in keyof F]: F[K]["Type"] };

type SchemaFor<T extends OntologyDefinition["objectTypes"][string]> = {
    fields: {
        [K in keyof T["properties"]]-?: Value<T["properties"][K]> &
            ({} extends Pick<T["properties"], K> ? { optional: true } : {});
    };
    options: { primaryKey: T["primaryKey"] };
};
type Schemas<O extends OntologyDefinition> = {
    [K in keyof O["objectTypes"]]: SchemaFor<O["objectTypes"][K]>;
};
type Edits<O extends OntologyDefinition> = {
    createObject: ReturnType<typeof createFor<Schemas<O>>>;
    updateObject: typeof updateObject;
    deleteObject: typeof deleteObject;
};
type ParametersRef<O extends OntologyDefinition, P, Targets> = Ref<P> & {
    [K in keyof Targets & keyof P]: Targets[K] extends keyof Schemas<O>
        ? ObjectParameter<Schemas<O>[Targets[K]]>
        : unknown;
};
type CaseBranch = { readonly when: Operand<boolean, "row">; readonly then: () => void };
type CaseElse = { readonly else: () => void };
type ClockCondition =
    | { readonly at: Operand<timestamp, "row">; readonly afterMs?: never }
    | { readonly afterMs: Operand<number, "row">; readonly at?: never };
type DeadlineOptions = (
    | { readonly timeoutMs?: Operand<number, "row">; readonly until?: never }
    | { readonly until: Operand<timestamp, "row">; readonly timeoutMs?: never }
) & {
    /** The timeout branch rejoins the success path after the callback. */
    readonly onTimeout?: () => void;
};
export interface ProgramScope<O extends OntologyDefinition, P, Targets = {}> {
    readonly query: QueryBuilder<O>;
    readonly parameters: ParametersRef<O, P, Targets>;
    /** Execute the first matching branch, like the query expression.
     * Every callback describes instructions at build time. */
    caseWhen(
        this: void,
        ...branches: [CaseBranch, ...CaseBranch[]] | [CaseBranch, ...CaseBranch[], CaseElse]
    ): void;
    /** Commit these ordinary action edits and the continuation in one
     * transaction. Only the authoring callback runs outside that transaction. */
    atomic(this: void, edits: (tx: Edits<O>) => readonly ObjectEdit[]): void;
    /** Submit an ordinary action. The binding is its committed receipt result.
     * Invoking another program returns its run id as soon as it is accepted. */
    applyAction<A extends keyof Actions<O> & string>(
        this: void,
        action: A,
        parameters: Args<Actions<O>[NoInfer<A>]["parameters"]>
    ): Result<Actions<O>[A]>;
    /** The signature selects the transport. Scalars are checkpoint values.
     * Stream items go to the private batch action and have no scalar result. */
    call<F extends keyof Functions<O> & string>(
        this: void,
        name: F,
        parameters: Args<Functions<O>[NoInfer<F>]["parameters"]>,
        ...options: Functions<O>[NoInfer<F>] extends { stream: true }
            ? [options?: { readonly batchSize?: number; readonly flushMs?: number }]
            : []
    ): Functions<O>[F] extends { stream: true } ? void : Ref<Functions<O>[F]["returnType"]>;
    /** Terminate the whole run. Only an author-supplied code is observable. */
    fail(this: void, code: string): void;
    /** Relative to first reaching this step, including time spent offline. */
    sleep(this: void, milliseconds: Operand<number, "row">): void;
    /** Resume once the timestamp is reached. Past instants continue immediately. */
    sleepUntil(this: void, timestamp: Operand<timestamp, "row">): void;
    waitFor(this: void, query: TypedQuery<unknown[]>, options?: DeadlineOptions): void;
    waitFor(this: void, clock: ClockCondition): void;
    /** Capture a projection, first row or aggregate once in this continuation. */
    snapshot<R>(this: void, query: TypedQuery<R>): Ref<R>;
    /** Freeze a keyed query or list expression once. Each item owns its
     * local bindings across retries. The outer scope resumes after all items. */
    forEach<R>(
        this: void,
        query: TypedQuery<R[]> | Expr<readonly R[], "row">,
        body: (row: Ref<R>) => void,
        options?: {
            readonly key?: keyof R & string;
            /** Opt in for a body containing a single applyAction. Other items
             * may commit even if one fails. Conflicts retain source order. */
            readonly concurrency?: number;
        }
    ): void;
}

const binding = (index: number) => "$step" + index;
function reference<T>(name: string): Ref<T> {
    return inputReferences<Record<string, unknown>>([name])[name] as Ref<T>;
}
const document = (ir: OntologyIR, query: TypedQuery<unknown>) => compileQuery(query, { ir }).document;

/** The callback runs once when authoring. Its only output is portable data.
 * Step results are expressions and can flow into later queries and actions. */
export function program<O extends OntologyDefinition, const F extends Record<string, Value>>(options: {
    readonly ontology: TypedOntology<O>;
    readonly parameters: F;
    readonly steps: (scope: ProgramScope<O, Parameters<F>>) => Record<string, unknown> | void;
}): DeliveryPlan<Parameters<F>> {
    const ir = options.ontology;
    const parameters = Object.entries(options.parameters).map(([name, value]) => ({
        name,
        displayName: name,
        type: value.ir,
    }));
    const plan = buildProgram(ir, parameters, options.steps);
    analyzeDelivery(ir, plan);
    return plan;
}

export function buildProgram<O extends OntologyDefinition, P, Targets = {}>(
    ir: OntologyIR,
    parameters: FieldDef[],
    body: (scope: ProgramScope<O, P, Targets>) => Record<string, unknown> | void
): DeliveryPlan<P> {
    if (parameters.some((f) => f.name.startsWith("$step")))
        throw new TypeError("Choose parameter names outside the reserved $step prefix.");
    // Open edges are connected as soon as the next operation is emitted.
    // Joins share one receiver, so storage grows with authored instructions,
    // even for many successive conditionals.
    const receivers: Record<string, Receiver> = {};
    type Node = { -readonly [K in keyof Receiver]: Receiver[K] };
    type Edge = { node: Node; key: "after" | "otherwise" | "each" | "onTimeout" };
    let tails: Edge[] = [];
    let count = 0;
    function streaming(name: string) {
        const fn = ir.functions.find((f) => f.name === name);
        return fn && resolveType(ir, fn.returnType).kind === "stream";
    }
    function emit(request: DeliveryRequest) {
        if (editing) throw new TypeError("Only object edits are allowed inside an atomic block.");
        const name = binding(count++);
        const save =
            (request.kind === "call" && !streaming(request.function)) ||
            (request.kind === "applyAction" && actionParameters(ir, request.action).returnType);
        const node: Node = { request, ...(save && { save: name }) };
        receivers[name] = node;
        for (const { node, key } of tails) node[key] = name;
        tails = [{ node, key: "after" }];
        return node;
    }
    function waitFor(condition: TypedQuery<unknown[]> | ClockCondition, options?: DeadlineOptions) {
        const rows = isTypedQuery(condition);
        const afterMs = rows ? options?.timeoutMs : condition.afterMs;
        const at = rows ? options?.until : condition.at;
        const node = emit({
            kind: "waitFor",
            ...(rows && { query: document(ir, condition) }),
            ...(afterMs !== undefined && { afterMs: lower(afterMs) }),
            ...(at !== undefined && { at: lower(at) }),
        });
        if (options?.onTimeout) {
            const matched = tails;
            tails = [{ node, key: "onTimeout" }];
            options.onTimeout();
            if (!node.onTimeout) throw new TypeError("A timeout handler must perform an operation.");
            tails.push(...matched);
        }
    }
    let editing = false;
    const result = body({
        parameters: inputReferences<P>(parameters.map((p) => p.name)) as ParametersRef<O, P, Targets>,
        query: queryBuilder<O>(),
        caseWhen(...args) {
            const { branches, otherwise } = caseArgs<CaseBranch, CaseElse>(args, "caseWhen");
            const joined: Edge[] = [];
            for (const branch of branches) {
                const node = emit({ kind: "if", condition: lower(branch.when) });
                branch.then();
                joined.push(...tails);
                tails = [{ node, key: "otherwise" }];
            }
            otherwise?.else();
            tails.push(...joined);
        },
        atomic(edits) {
            if (editing) throw new TypeError("Nested atomic blocks are not supported.");
            editing = true;
            const changes = edits({ createObject: createFor<Schemas<O>>(), updateObject, deleteObject });
            editing = false;
            emit(atomicProgram(changes));
        },
        applyAction(action, args) {
            const name = binding(count);
            const node = emit({ kind: "applyAction", action, parameters: projectRecord([], () => args) });
            return (node.save ? reference(name) : undefined) as Result<Actions<O>[typeof action]>;
        },
        call(name, args, ...options) {
            const field = binding(count);
            const node = emit({
                kind: "call",
                function: name,
                parameters: projectRecord([], () => args),
                ...options[0],
            });
            return (node.save ? reference(field) : undefined) as Functions<O>[typeof name] extends {
                stream: true;
            }
                ? void
                : Ref<Functions<O>[typeof name]["returnType"]>;
        },
        fail(code) {
            emit({ kind: "fail", code });
            tails = [];
        },
        sleep: (afterMs) => waitFor({ afterMs }),
        sleepUntil: (at) => waitFor({ at }),
        waitFor,
        snapshot<R>(query: TypedQuery<R>) {
            const name = binding(count);
            const node = emit({ kind: "snapshot", query: document(ir, query) });
            node.save = name;
            return reference<R>(name);
        },
        forEach<R>(
            query: TypedQuery<R[]> | Expr<readonly R[], "row">,
            body: (row: Ref<R>) => void,
            options?: { key?: keyof R & string; concurrency?: number }
        ) {
            const selected = isTypedQuery(query) ? document(ir, query) : undefined;
            const key = options?.key ?? (selected && inferredKey(ir, selected));
            if (selected && !key) throw new TypeError("Select a unique key for the program step.");
            if (!selected && key !== undefined) throw new TypeError("A key only applies to a query.");
            const input = binding(count);
            const node = selected
                ? emit({ kind: "snapshot", query: selected, key, input })
                : emit({ kind: "forEach", source: lower(query), input });
            const outer = tails;
            tails = [{ node, key: "each" }];
            body(reference<R>(input));
            if (!node.each) throw new TypeError("An item handler must perform at least one operation.");
            if (options?.concurrency !== undefined && options.concurrency !== 1) {
                const first = receivers[node.each]!;
                const request = first.request;
                if (request.kind !== "applyAction" || first.after !== undefined)
                    throw new TypeError("Concurrent items require one applyAction per item.");
                // The snapshot remains a durable boundary. The next call
                // receives an ordinary list of parameter objects.
                const batch: Receiver = {
                    request: {
                        kind: "applyActions",
                        action: request.action,
                        parameters: batchArguments(
                            input,
                            request.parameters,
                            selected ? undefined : lower(query)
                        ),
                        concurrency: options.concurrency,
                    },
                };
                if (selected) {
                    receivers[node.each] = batch;
                    node.request = { kind: "snapshot", query: selected, key };
                    node.save = input;
                    node.after = node.each;
                    tails = [{ node: batch, key: "after" }];
                } else {
                    delete receivers[node.each];
                    node.request = batch.request;
                    tails = [{ node, key: "after" }];
                }
                delete node.each;
            } else tails = outer;
        },
    });
    if (result !== undefined) {
        const output = projectRecord([], () => result);
        for (const { node } of tails) node.output = output;
    }
    const program = { parameters, entry: binding(0), receivers };
    return cloneDefinition(program);
}
