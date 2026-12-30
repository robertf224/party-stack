import { analyzeDelivery, type DeliveryPlan, type DeliveryRequest, type Receiver } from "./delivery.js";
import { actionParameters, inferredKey } from "./invocations.js";
import { cloneDefinition } from "./ir/clone.js";
import { atomicProgram, createFor, updateObject, deleteObject, type ObjectParameter } from "./program.js";
import {
    compileQuery,
    inputReferences,
    lower,
    projectRecord,
    queryBuilder,
    type QueryBuilder,
    type TypedQuery,
    type Operand,
    type Ref,
} from "./query/typed.js";
import type { TypedOntology, Value } from "./author.js";
import type { ObjectEdit, FieldDef, OntologyIR } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { timestamp } from "./utils/values.js";

type Actions<O extends OntologyDefinition> = O["actionTypes"];
type Functions<O extends OntologyDefinition> = O["functions"];
type Callable<O extends OntologyDefinition> = {
    [F in keyof Functions<O>]: Functions<O>[F] extends { stream: true } ? never : F;
}[keyof Functions<O>] &
    string;
type Streaming<O extends OntologyDefinition> = {
    [F in keyof Functions<O>]: Functions<O>[F] extends { stream: true } ? F : never;
}[keyof Functions<O>] &
    string;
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
export interface ProgramScope<O extends OntologyDefinition, P, Targets = {}> {
    readonly query: QueryBuilder<O>;
    readonly parameters: ParametersRef<O, P, Targets>;
    /** Branch on a typed expression. Both callbacks describe the graph at
     * build time. Only the chosen path runs, and both paths rejoin here. */
    when(this: void, condition: Operand<boolean, "row">, yes: () => void, no?: () => void): void;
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
    /** Call a non-streaming function as the submitting user. The returned
     * value is checkpointed, so keep secrets in encrypted handles. A lost
     * reply stops this run without repeating a possibly external effect. */
    call<F extends Callable<O>>(
        this: void,
        name: F,
        parameters: Args<Functions<O>[NoInfer<F>]["parameters"]>
    ): Ref<Functions<O>[F]["returnType"]>;
    /** Forward validated function items to the program's private batch
     * action. Only completed batches survive. The stream itself is never
     * reopened after an ambiguous invocation. */
    stream<F extends Streaming<O>>(
        this: void,
        name: F,
        parameters: Args<Functions<O>[NoInfer<F>]["parameters"]>,
        options?: { readonly batchSize?: number; readonly flushMs?: number }
    ): void;
    /** Relative to first reaching this step, including time spent offline. */
    sleep(this: void, milliseconds: Operand<number, "row">): void;
    /** Resume once the timestamp is reached. Past instants continue immediately. */
    sleepUntil(this: void, timestamp: Operand<timestamp, "row">): void;
    waitFor(this: void, query: TypedQuery<unknown[]>, options?: { readonly timeoutMs?: number }): void;
    forEach<R, A extends keyof Actions<O> & string>(
        this: void,
        query: TypedQuery<R[]>,
        options: {
            readonly key?: keyof R & string;
            readonly actionType: A;
        } & (R extends Actions<O>[A]["parameters"] ? unknown : never)
    ): void;
}

const binding = (index: number) => "$step" + index;
const document = (ir: OntologyIR, query: TypedQuery<unknown[]>) => compileQuery(query, { ir }).document;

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
    return buildProgram(ir, parameters, options.steps);
}

export function buildProgram<O extends OntologyDefinition, P>(
    ir: OntologyIR,
    parameters: FieldDef[],
    body: (scope: ProgramScope<O, P>) => Record<string, unknown> | void
): DeliveryPlan<P> {
    if (parameters.some((f) => f.name.startsWith("$step")))
        throw new TypeError("Choose parameter names outside the reserved $step prefix.");
    // Open edges are connected as soon as the next operation is emitted.
    // Joins share one receiver, so storage grows with authored instructions,
    // even for many successive conditionals.
    const receivers: Record<string, Receiver> = {};
    type Node = { -readonly [K in keyof Receiver]: Receiver[K] };
    type Edge = { node: Node; key: "then" | "otherwise" };
    let tails: Edge[] = [];
    let count = 0;
    function emit(request: DeliveryRequest) {
        if (editing) throw new TypeError("Only object edits are allowed inside an atomic block.");
        const name = binding(count++);
        const save =
            request.kind === "call" ||
            (request.kind === "applyAction" && actionParameters(ir, request.action).returnType);
        const node: Node = { request, ...(save && { save: name }) };
        receivers[name] = node;
        for (const { node, key } of tails) node[key] = name;
        tails = [{ node, key: "then" }];
        return node;
    }
    let editing = false;
    const result = body({
        parameters: inputReferences(parameters.map((p) => p.name)),
        query: queryBuilder<O>(),
        when(condition, yes, no) {
            const node = emit({ kind: "if", condition: lower(condition) });
            yes();
            const positive = tails;
            tails = [{ node, key: "otherwise" }];
            no?.();
            tails.push(...positive);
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
            emit({ kind: "applyAction", action, parameters: projectRecord([], () => args) });
            return (
                actionParameters(ir, action).returnType
                    ? inputReferences<Record<string, unknown>>([name])[name]
                    : undefined
            ) as Result<Actions<O>[typeof action]>;
        },
        call(name, args) {
            const field = binding(count);
            emit({ kind: "call", function: name, parameters: projectRecord([], () => args) });
            return inputReferences<Record<string, unknown>>([field])[field] as Ref<
                Functions<O>[typeof name]["returnType"]
            >;
        },
        stream(name, args, options) {
            emit({
                kind: "stream",
                function: name,
                parameters: projectRecord([], () => args),
                ...options,
            });
        },
        sleep(milliseconds) {
            emit({ kind: "sleep", milliseconds: lower(milliseconds) });
        },
        sleepUntil(timestamp) {
            emit({ kind: "sleepUntil", timestamp: lower(timestamp) });
        },
        waitFor(query, options) {
            emit({ kind: "waitFor", query: document(ir, query), ...options });
        },
        forEach(query, options) {
            const selected = document(ir, query);
            const key = options.key ?? inferredKey(ir, selected);
            if (!key) throw new TypeError("Select a unique key for the program step.");
            emit({ kind: "forEach", query: selected, key, action: options.actionType });
        },
    });
    if (result !== undefined) {
        const output = projectRecord([], () => result);
        for (const { node } of tails) node.output = output;
    }
    const program = { parameters, entry: binding(0), receivers };
    analyzeDelivery(ir, program);
    return cloneDefinition(program);
}
