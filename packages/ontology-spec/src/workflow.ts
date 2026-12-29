import { componentAction, type PrivateComponent } from "./component.js";
import { analyzeDelivery, type DeliveryPlan, type DeliveryRequest } from "./delivery.js";
import { actionParameters, inferredKey } from "./invocations.js";
import { cloneDefinition } from "./ir/clone.js";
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
import type { FieldDef, OntologyIR, QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { RecordExpression } from "./records.js";
import type { timestamp } from "./utils/values.js";

/** Serializable control flow. Each applyAction is one ordinary action transaction.
 * A wait observes current query membership. A forEach takes one snapshot and
 * performs one independently committed invocation per distinct key. */
export type WorkflowStep =
    | DeliveryRequest
    | {
          readonly kind: "invoke";
          readonly action: string;
          readonly parameters: RecordExpression;
      };

declare const input: unique symbol;
export interface WorkflowProgram<P = Record<string, unknown>> {
    readonly parameters: readonly FieldDef[];
    readonly steps: readonly WorkflowStep[];
    readonly result?: RecordExpression;
    readonly [input]?: P;
}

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

export interface ProgramScope<O extends OntologyDefinition, P> {
    readonly query: QueryBuilder<O>;
    readonly parameters: Ref<P>;
    /** Submit an ordinary action. The binding is its committed receipt result.
     * Invoking another workflow returns its run id as soon as it is accepted. */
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
    /** Forward validated function items to the component's private batch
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
export function workflow<O extends OntologyDefinition, const F extends Record<string, Value>>(options: {
    readonly ontology: TypedOntology<O>;
    readonly parameters: F;
    readonly steps: (scope: ProgramScope<O, Parameters<F>>) => Record<string, unknown> | void;
}): WorkflowProgram<Parameters<F>> {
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
): WorkflowProgram<P> {
    const steps: WorkflowStep[] = [];
    const result = body({
        parameters: inputReferences(parameters.map((p) => p.name)),
        query: queryBuilder<O>(),
        applyAction(action, args) {
            const index = steps.length;
            const name = binding(index);
            steps.push({ kind: "applyAction", action, parameters: projectRecord([], () => args) });
            return (
                actionParameters(ir, action).returnType
                    ? inputReferences<Record<string, unknown>>([name])[name]
                    : undefined
            ) as Result<Actions<O>[typeof action]>;
        },
        call(name, args) {
            const field = binding(steps.length);
            steps.push({ kind: "call", function: name, parameters: projectRecord([], () => args) });
            return inputReferences<Record<string, unknown>>([field])[field] as Ref<
                Functions<O>[typeof name]["returnType"]
            >;
        },
        stream(name, args, options) {
            steps.push({
                kind: "stream",
                function: name,
                parameters: projectRecord([], () => args),
                ...options,
            });
        },
        sleep(milliseconds) {
            steps.push({ kind: "sleep", milliseconds: lower(milliseconds) });
        },
        sleepUntil(timestamp) {
            steps.push({ kind: "sleepUntil", timestamp: lower(timestamp) });
        },
        waitFor(query, options) {
            steps.push({ kind: "waitFor", query: document(ir, query), ...options });
        },
        forEach(query, options) {
            const selected = document(ir, query);
            const key = options.key ?? inferredKey(ir, selected);
            if (!key) throw new TypeError("Select a unique key for the workflow step.");
            steps.push({ kind: "forEach", query: selected, key, action: options.actionType });
        },
    });
    const program = {
        parameters,
        steps,
        ...(result === undefined ? {} : { result: projectRecord([], () => result) }),
    };
    analyzeWorkflow(ir, program);
    return cloneDefinition(program);
}

/** A workflow is a source language for a chain of single deliveries. The
 * release contains only the callback edges and their ordinary expressions. */
export function lowerWorkflow<P>(ir: OntologyIR, program: WorkflowProgram<P>): DeliveryPlan<P> {
    if (!program.steps.length || program.steps.length > 256)
        throw new TypeError("A workflow needs between 1 and 256 steps.");
    if (program.parameters.some((f) => f.name.startsWith("$step")))
        throw new TypeError("Choose parameter names outside the reserved $step prefix.");
    return {
        parameters: program.parameters,
        entry: binding(0),
        receivers: Object.fromEntries(
            program.steps.map((step, index) => {
                const request = step.kind === "invoke" ? { ...step, kind: "applyAction" as const } : step;
                const save =
                    request.kind === "call" ||
                    (request.kind === "applyAction" && actionParameters(ir, request.action).returnType);
                return [
                    binding(index),
                    {
                        request,
                        ...(save && { save: binding(index) }),
                        ...(index + 1 === program.steps.length
                            ? program.result && { output: program.result }
                            : { then: binding(index + 1) }),
                    },
                ];
            })
        ),
    };
}
export function analyzeWorkflow(ir: OntologyIR, program: WorkflowProgram<unknown>) {
    const receivers = analyzeDelivery(ir, lowerWorkflow(ir, program));
    return { steps: receivers.map((r) => r.request), result: receivers.at(-1)?.output };
}

/** Bind the authoring language to an ordinary component. There is no
 * interpreter, progress schema or entry-point name baked into a release. */
export function bindWorkflow(component: PrivateComponent) {
    return componentAction(
        component,
        (ir, parameters, run) => lowerWorkflow(ir, buildProgram(ir, parameters, run)),
        { receipt: "runId" }
    );
}
