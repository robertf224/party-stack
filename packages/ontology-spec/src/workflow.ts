import { Temporal } from "temporal-polyfill";
import { actionParameters, analyzeRows, checkArguments, inferredKey } from "./invocations.js";
import { cloneDefinition } from "./ir/clone.js";
import { planTemporalQuery } from "./query/temporal.js";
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
import { analyzeQueryDocument } from "./query/validate.js";
import { analyzeRecord, compileRecord, recordExpression, type RecordExpression } from "./records.js";
import { resolveType } from "./utils/types.js";
import type { TypedOntology, Value } from "./author.js";
import type { Expression, FieldDef, OntologyIR, QueryDocument } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";
import type { timestamp } from "./utils/values.js";

/** Serializable control flow. Each applyAction is one ordinary action transaction.
 * A wait observes current query membership. A forEach takes one snapshot and
 * performs one independently committed invocation per distinct key. */
export type WorkflowStep =
    | {
          readonly kind: "applyAction" | "invoke";
          readonly action: string;
          readonly parameters: RecordExpression;
      }
    | { readonly kind: "call"; readonly function: string; readonly parameters: RecordExpression }
    | { readonly kind: "sleep"; readonly milliseconds: Expression }
    | { readonly kind: "sleepUntil"; readonly timestamp: Expression }
    | { readonly kind: "waitFor"; readonly query: QueryDocument; readonly timeoutMs?: number }
    | {
          readonly kind: "forEach";
          readonly query: QueryDocument;
          readonly key: string;
          readonly action: string;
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

function validateDelay(value: unknown) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw new TypeError("Sleep requires non-negative whole milliseconds.");
    return value;
}

function projection(ir: OntologyIR, fields: FieldDef[], expr: RecordExpression) {
    const { issues, types } = analyzeRecord(ir, fields, expr);
    if (issues.length) throw new TypeError("Invalid workflow expression. " + issues[0]!.message);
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
            "Use a single exact many-row workflow query over parameters and earlier results."
        );
    const inputs = new Set<string>();
    const snapshot = planTemporalQuery(query)?.snapshot(0) ?? query;
    const { issues } = analyzeQueryDocument(ir, snapshot, {
        inputs: fields,
        onInput: (name) => inputs.add(name),
    });
    if (issues.length) throw new TypeError("Invalid workflow query. " + issues[0]!.message);
    return {
        name: root.value.name,
        query: inputs.size ? { ...query, inputs: fields.filter((field) => inputs.has(field.name)) } : query,
    };
}

/** Validate on construction and again when accepting an encoded release.
 * No action can reference a later step or a binding introduced by a wait. */
export function analyzeWorkflow(ir: OntologyIR, program: WorkflowProgram<unknown>) {
    const fields = [...program.parameters];
    if (!program.steps.length || program.steps.length > 256)
        throw new TypeError("A workflow needs between 1 and 256 steps.");
    if (
        new Set(fields.map((f) => f.name)).size !== fields.length ||
        fields.some((f) => !f.name.trim() || f.name.startsWith("$step"))
    )
        throw new TypeError("Choose distinct workflow parameter names outside the reserved $step prefix.");
    const steps = program.steps.map((step, index) => {
        switch (step.kind) {
            case "invoke": // Stored programs from before the authoring rename.
            case "applyAction": {
                const action = actionParameters(ir, step.action);
                const { types, evaluate } = projection(ir, fields, step.parameters);
                checkArguments(ir, action.parameters, types);
                const name = binding(index);
                if (action.returnType) fields.push({ name, displayName: name, type: action.returnType });
                return {
                    kind: "applyAction" as const,
                    action: action.name,
                    parameters: evaluate,
                    result: action.returnType ? name : undefined,
                };
            }
            case "call": {
                const fn = ir.functions.find((f) => f.name === step.function);
                if (!fn) throw new TypeError("Unknown workflow function " + step.function + ".");
                if (resolveType(ir, fn.returnType).kind === "stream")
                    throw new TypeError("A workflow cannot checkpoint a function stream.");
                const { types, evaluate } = projection(ir, fields, step.parameters);
                checkArguments(ir, fn.parameters, types);
                const name = binding(index);
                fields.push({ name, displayName: name, type: fn.returnType });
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
                        if (!(result instanceof Temporal.Instant))
                            throw new TypeError("Expected a timestamp.");
                        return result.round({ smallestUnit: "millisecond", roundingMode: "ceil" })
                            .epochMilliseconds;
                    },
                };
            }
            case "waitFor": {
                const { timeoutMs } = step;
                if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))
                    throw new TypeError("A workflow timeout must be positive milliseconds.");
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
                throw new TypeError("Unknown workflow step.");
        }
    });
    return { steps, result: program.result && projection(ir, fields, program.result).evaluate };
}
