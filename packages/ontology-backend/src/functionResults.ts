import {
    decodeOutput,
    parseOutputText,
    resolveReturnType,
    validateModelCall,
} from "@party-stack/ontology-spec/models";
import { Effect, Predicate } from "effect";
import { BackendError } from "./errors.js";
import type { AttachmentUpload } from "./index.js";
import type { OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { FunctionResult } from "@party-stack/ontology-spec/models";

const invalid = (message: string, issues?: BackendError["issues"]) =>
    new BackendError({
        operation: "executeFunction",
        kind: "InvalidRequest",
        retryable: false,
        message,
        issues,
    });

/**
 * Check a call to a function that takes its return type from a parameter, or follows the `model`
 * contract, before it runs. Resolves to the type the result decodes against, or undefined for an
 * ordinary function, whose result passes through unchanged.
 */
export const checkFunctionCall = Effect.fnUntraced(function* (
    ir: OntologyIR,
    name: string,
    parameters: Record<string, unknown>
): Effect.fn.Return<TypeDef | undefined, BackendError> {
    const fn = ir.functions.find((candidate) => candidate.name === name);
    if (!fn || (fn.returnTypeArgument === undefined && fn.contract === undefined)) return undefined;
    if (fn.contract === "model") {
        const issues = validateModelCall(ir, fn, parameters);
        if (issues.length) return yield* invalid("Invalid model call.", issues);
    }
    if (fn.returnTypeArgument === undefined) return undefined;
    const resolved = resolveReturnType(ir, fn, parameters);
    if (!resolved.ok) return yield* invalid("Invalid return type argument.", resolved.issues);
    return resolved.type;
});

/**
 * Decode a result against the type a call resolved: text as written, or JSON (as text, or already
 * parsed) decoded keeping what it can (see `decodeOutput`). Fails `ValidationFailed` only when the
 * root is invalid. No value from the result goes into an error.
 */
export const decodeFunctionResult = Effect.fnUntraced(function* (
    ir: OntologyIR,
    type: TypeDef,
    raw: unknown
): Effect.fn.Return<FunctionResult, BackendError> {
    const parsed =
        Predicate.isString(raw) && type.kind !== "string"
            ? parseOutputText(raw)
            : ({ ok: true, value: raw } as const);
    if (!parsed.ok)
        return yield* new BackendError({
            operation: "executeFunction",
            kind: "InvalidResponse",
            retryable: false,
            message: "The function's result isn't JSON.",
        });
    const decoded = decodeOutput(ir, type, parsed.value);
    if (!decoded.ok)
        return yield* new BackendError({
            operation: "executeFunction",
            kind: "ValidationFailed",
            retryable: false,
            message: "The function's result doesn't match its type.",
            issues: decoded.issues,
        });
    return { value: decoded.value, issues: decoded.issues };
});

export type ExecuteFunction = (
    name: string,
    parameters: Record<string, unknown>,
    attachmentUploads?: readonly AttachmentUpload[]
) => Effect.Effect<unknown, BackendError>;

/** A provider's `executeFunction` with typed results: functions that take their return type from
 * a parameter are checked before they run and decoded after, as `FunctionResult`s. */
export const withFunctionResults =
    (ir: OntologyIR, execute: ExecuteFunction): ExecuteFunction =>
    (name, parameters, attachmentUploads) =>
        Effect.flatMap(checkFunctionCall(ir, name, parameters), (type) =>
            type === undefined
                ? execute(name, parameters, attachmentUploads)
                : Effect.flatMap(execute(name, parameters, attachmentUploads), (raw) =>
                      decodeFunctionResult(ir, type, raw)
                  )
        );
