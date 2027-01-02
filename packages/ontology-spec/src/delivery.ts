import { Temporal } from "temporal-polyfill";
import { actionParameters, analyzeFields, analyzeRows, checkArguments } from "./invocations.js";
import { validateTransaction } from "./ir/validate.js";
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

export type Invocation =
    | { readonly kind: "notify" }
    | AtomicProgram
    | {
          readonly kind: "applyAction";
          readonly action: string;
          readonly parameters: RecordExpression;
      }
    | {
          /** A list of independent requests with individual commitment, not a
           * transaction. Only the authority may certify concurrent dispatch. */
          readonly kind: "applyActions";
          readonly action: string;
          readonly parameters: Expression;
          readonly concurrency: number;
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
      };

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

export function prepareInvocation(ir: OntologyIR, fields: FieldDef[], request: Invocation, save?: string) {
    switch (request.kind) {
        case "notify":
            return request;
        case "atomic": {
            if (!request.edits.length) throw new TypeError("An atomic block needs at least one edit.");
            const action: ActionTypeDef = {
                name: "atomic",
                displayName: "Atomic",
                parameters: [...fields],
                program: request,
            };
            const errors = validateTransaction(ir, action);
            if (errors.length) throw new TypeError("Invalid atomic block. " + errors[0]!.message);
            return { kind: "atomic" as const, action };
        }
        case "applyAction": {
            const action = actionParameters(ir, request.action);
            const { types, evaluate } = projection(ir, fields, request.parameters);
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
        case "applyActions": {
            if (
                !Number.isSafeInteger(request.concurrency) ||
                request.concurrency < 1 ||
                request.concurrency > 128
            )
                throw new TypeError("Action concurrency must be between 1 and 128.");
            if (save !== undefined) throw new TypeError("A batch cannot bind a single receipt.");
            const action = actionParameters(ir, request.action);
            const { types, evaluate } = projection(
                ir,
                fields,
                recordExpression({ items: request.parameters })
            );
            const type = types.get("items");
            const list = type && resolveType(ir, type);
            const item = list?.kind === "list" && resolveType(ir, list.value.elementType);
            if (!item || item.kind !== "struct") throw new TypeError("Expected a list of action parameters.");
            checkArguments(ir, action.parameters, new Map(item.value.fields.map((f) => [f.name, f.type])));
            return { ...request, parameters: evaluate };
        }
        case "call": {
            const fn = ir.functions.find((f) => f.name === request.function);
            if (!fn) throw new TypeError("Unknown delivery function " + request.function + ".");
            const type = resolveType(ir, fn.returnType);
            if (save !== undefined && type.kind === "stream")
                throw new TypeError("A delivery cannot checkpoint a function stream.");
            const { types, evaluate } = projection(ir, fields, request.parameters);
            checkArguments(ir, fn.parameters, types);
            if (type.kind === "stream") {
                const { batchSize = 32, flushMs = 32 } = request;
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
            if (request.batchSize !== undefined || request.flushMs !== undefined)
                throw new TypeError("Batch settings require a streaming function.");
            const name = save;
            if (name) fields.push({ name, displayName: name, type: fn.returnType });
            return { kind: request.kind, function: fn.name, parameters: evaluate, result: name };
        }
        case "sleep":
        case "sleepUntil": {
            const relative = request.kind === "sleep";
            const value = relative ? request.milliseconds : request.timestamp;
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
            const { timeoutMs } = request;
            if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))
                throw new TypeError("A delivery timeout must be positive milliseconds.");
            return { kind: request.kind, ...read(ir, fields, request.query), timeoutMs };
        }
        case "snapshot": {
            const { query, name } = read(ir, fields, request.query);
            const { fields: columns } = analyzeFields(ir, query);
            const members = Array.from(columns, ([name, type]) => {
                if (!type) throw new TypeError("Missing column type for " + name);
                return { name, displayName: name, type };
            });
            const { keyType } = analyzeRows(ir, query, request.key, members);
            const item: TypeDef = { kind: "struct", value: { fields: members } };
            if (save)
                fields.push({
                    name: save,
                    displayName: save,
                    type: { kind: "list", value: { elementType: item } },
                });
            return {
                kind: request.kind,
                query,
                name,
                key: request.key,
                keyType,
                item,
                result: save,
                parameters: [...columns.keys()],
            };
        }
        default:
            throw new TypeError("Unknown delivery request.");
    }
}

/** Private action addresses are local to one installed implementation.
 * A receipt can write a result, or request a fresh subscription with its
 * own arguments. Neither declaration executes when it is installed. */
export interface PrivateAction {
    readonly parameters: readonly FieldDef[];
    readonly request: Invocation;
    readonly save?: string;
    readonly onResult: Expression;
    readonly onTimeout?: Expression;
    readonly metadata?: Record<string, unknown>;
}
export interface PrivateActions {
    readonly parameters: readonly FieldDef[];
    readonly start: Expression;
    readonly actions: Readonly<Record<string, PrivateAction>>;
}

export interface PrivateMessage {
    readonly actionType: string;
    readonly parameters: Record<string, unknown>;
}
export interface PrivateReply {
    /** Static domain rejection. An input must never reach public progress
     * by masquerading as an error or a destination. */
    readonly errorCode?: string;
    readonly subscription?: PrivateMessage;
    readonly metadata?: Record<string, unknown>;
    readonly result?: Record<string, unknown>;
}

function fieldsOf(e: Expression) {
    if (e.kind !== "struct") throw new TypeError("Expected a private message.");
    return new Map(e.value.fields.map((f) => [f.name, f.value]));
}

/** Validate every possible message, even an arm not taken at runtime.
 * Receiver names are static. A user parameter can never choose a private
 * action, add an import, or control the receiver of a remote result. */
export function preparePrivateActions(
    ir: OntologyIR,
    source: PrivateActions,
    checkOutput?: (types: ReadonlyMap<string, TypeDef | undefined> | undefined) => void,
    checkMetadata?: (value: unknown) => void
) {
    const entries = Object.entries(source.actions);
    if (!entries.length || entries.length > 256) throw new TypeError("Invalid number of private actions.");
    const unique = (fields: readonly FieldDef[]) => {
        if (fields.some((f) => !f.name.trim()) || new Set(fields.map((f) => f.name)).size !== fields.length)
            throw new TypeError("Choose distinct parameter names.");
    };
    unique(source.parameters);
    function prepare(expr: Expression, inputs: FieldDef[], initial = false) {
        const read = compileRecord(recordExpression({ message: expr }));
        function validate(e: Expression) {
            if (e.kind === "case") {
                for (const branch of e.value.branches) {
                    const type = projection(
                        ir,
                        inputs,
                        recordExpression({ value: branch.condition })
                    ).types.get("value");
                    if (!type || resolveType(ir, type).kind !== "boolean")
                        throw new TypeError("Expected a boolean condition.");
                    validate(branch.result);
                }
                validate(e.value.else);
                return;
            }
            const fields = fieldsOf(e);
            const rejection = fields.get("errorCode");
            if (rejection) {
                if (
                    initial ||
                    fields.size !== 1 ||
                    rejection.kind !== "literal" ||
                    typeof rejection.value.value !== "string" ||
                    !rejection.value.value.trim()
                )
                    throw new TypeError("Expected a static action error code.");
                return;
            }
            const subscription = fields.get("subscription");
            if (subscription) {
                const message = fieldsOf(subscription);
                const address = message.get("actionType");
                const args = message.get("parameters");
                if (
                    fields.size !== 1 ||
                    message.size !== 2 ||
                    address?.kind !== "literal" ||
                    typeof address.value.value !== "string" ||
                    !Object.hasOwn(source.actions, address.value.value) ||
                    args?.kind !== "struct"
                )
                    throw new TypeError("Expected a declared private action and its arguments.");
                const target = source.actions[address.value.value]!;
                const { types } = projection(ir, inputs, args);
                // A checked list access is optional in a general expression.
                // Decode the actual message against its destination on every send.
                for (const f of args.value.fields) {
                    const t = types.get(f.name);
                    if (f.value.kind === "elementAt" && t?.kind === "optional")
                        types.set(f.name, t.value.type);
                }
                checkArguments(ir, target.parameters, types);
            } else {
                if (initial || [...fields.keys()].some((k) => k !== "metadata" && k !== "result"))
                    throw new TypeError("Invalid private result.");
                const metadata = fields.get("metadata");
                if (metadata) {
                    // Only implementation constants may be exposed as progress.
                    // A result expression must not smuggle private inputs into it.
                    if (metadata.kind !== "literal")
                        throw new TypeError("Expected static delivery metadata.");
                    checkMetadata?.(metadata.value.value);
                }
                const result = fields.get("result");
                if (result && result.kind !== "struct") throw new TypeError("Expected a result struct.");
                checkOutput?.(result ? projection(ir, inputs, result).types : undefined);
                if (result && !checkOutput) projection(ir, inputs, result);
            }
        }
        validate(expr);
        return (values: Record<string, unknown>) => read(values).message as PrivateReply;
    }
    const actions = new Map(
        entries.map(([name, action]) => {
            if (!name.trim()) throw new TypeError("Empty private action name.");
            checkMetadata?.(action.metadata ?? {});
            unique(action.parameters);
            const fields = [...action.parameters];
            const { save, onTimeout } = action;
            if (
                save !== undefined &&
                (!save.trim() ||
                    fields.some((f) => f.name === save) ||
                    !["call", "applyAction", "snapshot"].includes(action.request.kind))
            )
                throw new TypeError("Invalid action result binding.");
            const request = prepareInvocation(ir, fields, action.request, save);
            if (onTimeout && (request.kind !== "waitFor" || request.timeoutMs === undefined))
                throw new TypeError("A timeout handler requires a query deadline.");
            return [
                name,
                {
                    request,
                    parameters: action.parameters,
                    metadata: action.metadata,
                    onResult: prepare(action.onResult, fields),
                    onTimeout: onTimeout && prepare(onTimeout, [...action.parameters]),
                },
            ] as const;
        })
    );
    return { actions, start: prepare(source.start, [...source.parameters], true) };
}
