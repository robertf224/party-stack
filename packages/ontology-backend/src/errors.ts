import {
    valueChecks,
    type ActionTypeDef,
    type Check,
    type NamedTypeDef,
    type TypeDef,
    type ValidationIssue,
} from "@party-stack/ontology-spec";
import { checkDetails } from "@party-stack/ontology-spec/effect";
import { OntologyStorageError } from "@party-stack/ontology-storage";
import { BlobStorageError } from "@party-stack/ontology-storage/blobs";
import { Predicate, Schema, type SchemaIssue, Redacted } from "effect";
import { HttpClientError } from "effect/http";
import { RpcClientError } from "effect/rpc";

export type { ValidationIssue };
export const ValidationIssueSchema = Schema.Struct({
    message: Schema.String,
    path: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
    code: Schema.optional(Schema.String),
    category: Schema.optional(Schema.Literals(["input", "reference", "custom"])),
    source: Schema.optional(Schema.Literals(["parameter", "submission", "user-facing"])),
    messageSource: Schema.optional(Schema.Literals(["standard", "configured"])),
});
export const ValidationReportSchema = Schema.Union([
    Schema.Struct({ certain: Schema.Literal(false) }),
    Schema.Struct({
        certain: Schema.Literal(true),
        value: Schema.Union([
            Schema.Struct({ kind: Schema.Literal("ok"), value: Schema.Void }),
            Schema.Struct({ kind: Schema.Literal("err"), value: Schema.Array(ValidationIssueSchema) }),
        ]),
    }),
]);
export type ValidationReport = typeof ValidationReportSchema.Type;

export const BackendErrorKindSchema = Schema.Literals([
    "Unauthenticated",
    "Forbidden",
    "NotFound",
    "ValidationFailed",
    "InvalidRequest",
    "InvalidResponse",
    "InvalidConfiguration",
    "Conflict",
    "NotImplemented",
    "RateLimited",
    "Unavailable",
    "Internal",
    "HistoryExpired",
    "SessionExpired",
    "SessionReplaced",
    "ViewReplaced",
    "ResultExpired",
    "SourceMismatch",
    "SchemaMismatch",
]);
export type BackendErrorKind = typeof BackendErrorKindSchema.Type;
const Fields = {
    operation: Schema.String,
    kind: BackendErrorKindSchema,
    message: Schema.String,
    retryable: Schema.Boolean,
    actionOutcome: Schema.optional(Schema.Literals(["not-committed", "unknown"])),
    retryAfterMs: Schema.optional(Schema.Finite),
    issues: Schema.optional(Schema.Array(ValidationIssueSchema)),
    /** Set when an action is still pending behind an earlier blocked action: its queue
     * stopped there and sends nothing after it until that action is retried, reconciled
     * or removed. The waiting action keeps its place in the queue. */
    blockedBy: Schema.optional(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            failure: Schema.optional(BackendErrorKindSchema),
        })
    ),
    cause: Schema.optional(Schema.Defect()),
};
/** Shared wire schema; hooks narrow the kind without duplicating error classes. */
export class BackendError<
    K extends BackendErrorKind = BackendErrorKind,
> extends Schema.TaggedError<BackendError>()("BackendError", Fields) {
    declare readonly kind: K;
    constructor(properties: Omit<Schema.Struct.Type<typeof Fields>, "kind"> & { readonly kind: K }) {
        super(properties);
    }
}
/** HTTP bindings share these statuses; RPC still carries the typed error schema. */
export const backendErrorStatus = (error: Pick<BackendError, "kind">): number =>
    ({
        Unauthenticated: 401,
        Forbidden: 403,
        NotFound: 404,
        ValidationFailed: 422,
        InvalidRequest: 400,
        InvalidResponse: 502,
        InvalidConfiguration: 500,
        Conflict: 409,
        NotImplemented: 501,
        RateLimited: 429,
        Unavailable: 503,
        Internal: 500,
        HistoryExpired: 409,
        SessionExpired: 409,
        SessionReplaced: 409,
        ViewReplaced: 409,
        ResultExpired: 409,
        SourceMismatch: 409,
        SchemaMismatch: 409,
    })[error.kind];
export type OperationErrorKind =
    | "Unauthenticated"
    | "Forbidden"
    | "NotFound"
    | "ValidationFailed"
    | "InvalidRequest"
    | "InvalidResponse"
    | "InvalidConfiguration"
    | "Conflict"
    | "NotImplemented"
    | "RateLimited"
    | "Unavailable"
    | "Internal";
export type ApplyActionError = BackendError<OperationErrorKind>;
export type ValidateActionError = BackendError<OperationErrorKind>;
export type ReplicationErrorKind =
    | "HistoryExpired"
    | "SessionExpired"
    | "SessionReplaced"
    | "ViewReplaced"
    | "ResultExpired"
    | "SourceMismatch"
    | "SchemaMismatch";
export type ReplicationError = BackendError<ReplicationErrorKind>;
export type LoadSubsetError = BackendError<
    Exclude<OperationErrorKind, "ValidationFailed"> | "HistoryExpired"
>;

export const unauthenticated = (message = "Authentication is required.", options?: ErrorOptions) =>
    new BackendError({
        operation: "authentication",
        kind: "Unauthenticated",
        message,
        retryable: false,
        actionOutcome: "not-committed",
        cause: options?.cause,
    });
export const isUnauthenticatedError = (error: unknown): error is BackendError<"Unauthenticated"> =>
    error instanceof BackendError && error.kind === "Unauthenticated";

/** Unknown outcomes apply to dispatch/execution failures, never ordinary rejections. */
export const isUnknownActionOutcome = (error: BackendError) =>
    error.actionOutcome === "unknown" ||
    (error.actionOutcome === undefined &&
        (error.kind === "Unavailable" || error.kind === "Internal" || error.kind === "InvalidResponse"));

const ProviderFailure = Schema.Struct({
    reason: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Unknown),
    response: Schema.optional(
        Schema.Struct({
            status: Schema.Number,
            headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
        })
    ),
    retryAfterMs: Schema.optional(Schema.Finite),
    status: Schema.optional(Schema.Number),
    statusCode: Schema.optional(Schema.Number),
    errorCode: Schema.optional(Schema.String),
    errorName: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
    parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
/** Normalize SDK failures. No provider message/body is made public by this classifier. */
export function classifyBackendFailure(operation: string, cause: unknown): BackendError {
    if (cause instanceof BackendError) return cause;
    // Effect RPC currently puts HTTP EOF in RpcClientDefect alongside decoding
    // failures. Only its two explicit EOF cases mean transport loss; malformed
    // frames must remain terminal InvalidResponse failures. Replace this narrow
    // normalization when upstream exposes a structured interrupted-response reason.
    if (
        cause instanceof RpcClientError.RpcClientError &&
        cause.reason._tag === "RpcClientDefect" &&
        (cause.reason.message === "HTTP response ended before RPC request completed" ||
            cause.reason.message === "Received empty HTTP response from RPC server")
    )
        return new BackendError({
            operation,
            kind: "Unavailable",
            message: "The RPC connection was interrupted.",
            retryable: true,
            actionOutcome: "unknown",
            cause: Redacted.make(cause),
        });
    if (
        (cause instanceof RpcClientError.RpcClientError && cause.reason._tag === "RpcClientDefect") ||
        (cause instanceof HttpClientError.HttpClientError && cause.reason._tag === "DecodeError")
    )
        return new BackendError({
            operation,
            kind: "InvalidResponse",
            message: "The source returned an invalid response.",
            retryable: false,
            actionOutcome: "unknown",
            cause: Redacted.make(cause),
        });
    if (
        cause instanceof HttpClientError.HttpClientError &&
        (cause.reason._tag === "EncodeError" || cause.reason._tag === "InvalidUrlError")
    )
        return new BackendError({
            operation,
            kind: cause.reason._tag === "EncodeError" ? "InvalidRequest" : "InvalidConfiguration",
            message: "The request could not be constructed.",
            retryable: false,
            actionOutcome: "not-committed",
            cause: Redacted.make(cause),
        });
    const blob =
        cause instanceof BlobStorageError
            ? cause
            : cause instanceof OntologyStorageError && cause.reason._tag === "BlobStorageError"
              ? cause.reason
              : undefined;
    if (blob) {
        return new BackendError({
            operation,
            kind:
                blob.kind === "NotFound"
                    ? "NotFound"
                    : blob.kind === "InvalidValue"
                      ? "InvalidRequest"
                      : blob.kind === "Busy" || blob.kind === "Conflict"
                        ? "Conflict"
                        : "Unavailable",
            message:
                blob.kind === "NotFound"
                    ? "Attachment is unavailable."
                    : blob.kind === "Busy"
                      ? "Attachment upload is still in progress."
                      : blob.kind === "Conflict"
                        ? "Attachment state conflicts with this operation."
                        : blob.kind === "InvalidValue"
                          ? "Invalid attachment value."
                          : "Attachment storage is unavailable.",
            retryable: blob.kind === "Busy" || blob.kind === "Bytes",
            cause: Redacted.make(cause),
        });
    }
    if (cause instanceof OntologyStorageError) {
        const reason = cause.reason;
        const kind: BackendErrorKind =
            reason._tag === "QueryError"
                ? "InvalidRequest"
                : reason._tag === "ConfigurationError" || reason._tag === "IndexError"
                  ? "InvalidConfiguration"
                  : reason._tag === "DefinitionMismatch" || reason._tag === "SchemaMismatch"
                    ? "SchemaMismatch"
                    : reason._tag === "UniqueConstraint" || reason._tag === "ManagedObjectConflict"
                      ? "Conflict"
                      : reason._tag === "StorageError" ||
                          (reason._tag === "TransactionError" && reason.kind === "Backend")
                        ? "Unavailable"
                        : "Internal";
        return new BackendError({
            operation,
            kind,
            message:
                kind === "InvalidRequest"
                    ? "Invalid storage query."
                    : kind === "SchemaMismatch"
                      ? "Storage schema changed; migrate or reset explicitly."
                      : reason._tag === "ManagedObjectConflict"
                        ? "A managed object was edited outside this deployment."
                        : "Storage operation failed.",
            retryable: cause.isRetryable,
            cause: Redacted.make(cause),
        });
    }
    let candidate = cause;
    let value: typeof ProviderFailure.Type | undefined;
    for (let depth = 0; depth < 5; depth++) {
        if (candidate instanceof BackendError) return candidate;
        const decoded = Schema.decodeUnknownOption(ProviderFailure)(candidate);
        if (decoded._tag === "None") break;
        value = decoded.value;
        if (value.cause instanceof BackendError) return value.cause;
        if (
            value.status !== undefined ||
            value.statusCode !== undefined ||
            value.errorCode !== undefined ||
            value.code !== undefined ||
            value.errorName !== undefined ||
            value.response
        )
            break;
        candidate = value.reason ?? value.cause;
    }
    const status = value?.status ?? value?.statusCode ?? value?.response?.status;
    const code = value?.errorCode ?? value?.code;
    const name = value?.errorName?.split(":").at(-1);
    const kind: OperationErrorKind =
        status === 501
            ? "NotImplemented"
            : status === 401 || code === "UNAUTHORIZED" || code === "INVALID_SESSION_ID"
              ? "Unauthenticated"
              : status === 429 || code === "REQUEST_LIMIT_EXCEEDED" || name === "RateLimitReached"
                ? "RateLimited"
                : status === 403 || code === "PERMISSION_DENIED" || code === "INSUFFICIENT_ACCESS_OR_READONLY"
                  ? "Forbidden"
                  : status === 404 || code === "NOT_FOUND"
                    ? "NotFound"
                    : name === "FunctionEncounteredUserFacingError" ||
                        name === "QueryEncounteredUserFacingError"
                      ? "ValidationFailed"
                      : code === "FIELD_CUSTOM_VALIDATION_EXCEPTION" || code === "REQUIRED_FIELD_MISSING"
                        ? "ValidationFailed"
                        : status === 400 || code === "INVALID_ARGUMENT"
                          ? "InvalidRequest"
                          : status === 409
                            ? "Conflict"
                            : "Unavailable";
    const authored =
        name === "FunctionEncounteredUserFacingError" || name === "QueryEncounteredUserFacingError";
    const issues: readonly ValidationIssue[] | undefined =
        authored && Predicate.isString(value?.parameters?.message)
            ? [
                  {
                      message: value.parameters.message,
                      code: "custom",
                      category: "custom",
                      source: "user-facing",
                      messageSource: "configured",
                  },
              ]
            : undefined;
    const seconds = value?.response?.headers?.["retry-after"];
    const retryAfterMs =
        value?.retryAfterMs ??
        (seconds !== undefined && /^\d+(?:\.\d+)?$/.test(seconds) ? Number(seconds) * 1_000 : undefined);
    return new BackendError({
        operation,
        kind,
        retryAfterMs,
        message: {
            Unauthenticated: "Authentication is required.",
            Forbidden: "This operation is not permitted.",
            NotFound: "Resource not found.",
            ValidationFailed: "Submission failed validation.",
            InvalidRequest: "The request is invalid.",
            InvalidResponse: "The source returned an invalid response.",
            InvalidConfiguration: "The service is configured incorrectly.",
            Conflict: "The operation conflicts with current state.",
            NotImplemented: "This operation is not implemented.",
            RateLimited: "Too many requests. Try again later.",
            Unavailable: "The service is unavailable. Try again later.",
            Internal: "The operation could not be completed.",
        }[kind],
        retryable: kind === "Unavailable" || kind === "RateLimited",
        actionOutcome: kind === "Unavailable" ? "unknown" : "not-committed",
        issues,
        cause: Redacted.make(cause),
    });
}

export interface ErrorProjectionContext {
    readonly contract?: { action: ActionTypeDef; types: readonly NamedTypeDef[] };
    /** Visible action parameter paths. Hidden/fixed parameters must not appear in public issues. */
    readonly parameters?: readonly string[];
    readonly objectReferenceParameters?: readonly string[];
    /** An upstream connection failure cannot request downstream sign-in. */
    readonly upstream?: boolean;
}
export type ErrorProjection =
    | "forward"
    | "projected"
    | ((error: BackendError, context: ErrorProjectionContext) => BackendError);
// Reconstruct authored diagnostics from the public signature. Never forward
// arbitrary provider text, a path into a hidden parameter, or a bound predicate.
function publicCheck(
    issue: ValidationIssue,
    contract: NonNullable<ErrorProjectionContext["contract"]>
): ValidationIssue | undefined {
    const path = issue.path ?? [];
    function find(checks: readonly Check[] | undefined, offset: number): ValidationIssue | undefined {
        const matches = checks?.filter(
            (check) =>
                check.code === issue.code &&
                (check.code !== undefined || check.message === issue.message) &&
                (check.path?.length ?? 0) === path.length - offset &&
                (check.path ?? []).every((key, i) => path[i + offset] === key)
        );
        if (!matches || matches.length !== 1) return;
        const [rule] = matches;
        if (!rule || (!rule.code && !rule.message)) return;
        return {
            message: rule.message ?? "A check failed.",
            messageSource: rule.message ? "configured" : "standard",
            source: issue.source,
            category: "custom",
            ...(rule.code && { code: rule.code }),
            ...(path.length && { path }),
        };
    }
    if (issue.source === "submission") return find(contract.action.checks, 0);
    if (issue.source !== "parameter") return;
    let type: TypeDef | undefined = contract.action.parameters.find((p) => p.name === path[0])?.type;
    for (let i = 1, depth = 0; type && depth < 64; depth++) {
        const diagnostic = find(valueChecks(type), i);
        if (diagnostic) return diagnostic;
        if (type.kind === "reference") {
            const name: string = type.value.name;
            type = contract.types.find((t) => t.name === name)?.type;
        } else if (type.kind === "optional") type = type.value.type;
        else if (type.kind === "struct") {
            const name = path[i++];
            type = type.value.fields.find((f) => f.name === name)?.type;
        } else if (type.kind === "list" && typeof path[i] === "number") {
            type = type.value.elementType;
            i++;
        } else return;
    }
    return;
}
export function projectValidationIssue(
    issue: ValidationIssue,
    context: ErrorProjectionContext
): ValidationIssue | undefined {
    if (issue.category === "custom" && context.contract) return publicCheck(issue, context.contract);
    const parameter = issue.path?.[0];
    if (!Predicate.isString(parameter) || !context.parameters?.includes(parameter)) return undefined;
    if (issue.category === "input") {
        const standard: Readonly<Record<string, string>> = {
            required: "A value is required.",
            type: "Enter a valid value.",
            range: "Enter a value in the allowed range.",
            arraySize: "Choose an allowed number of items.",
            stringLength: "Enter a value of the allowed length.",
            regex: "Enter a value in the required format.",
        };
        const message = issue.messageSource === "standard" ? issue.message : standard[issue.code ?? ""];
        if (message)
            return {
                message,
                path: issue.path,
                code: issue.code,
                category: "input",
                messageSource: "standard",
            };
    }
    if (issue.code === "InvalidObjectReference")
        return { message: "Choose a valid value.", path: issue.path, code: "InvalidObjectReference" };
    return undefined;
}
/** Forwarding preserves the original error. Projection removes raw causes and
 * cannot change execution/retry facts. */
export function projectBackendError(
    error: BackendError,
    policy: ErrorProjection = "projected",
    context: ErrorProjectionContext = {}
): BackendError {
    if (policy === "forward") return error;
    const shown = typeof policy === "function" ? policy(error, context) : error;
    const kind = error.kind === "Unauthenticated" && context.upstream ? "Unavailable" : shown.kind;
    const issues =
        shown.kind !== "ValidationFailed"
            ? undefined
            : policy === "projected"
              ? error.issues?.flatMap((issue) => {
                    const visible = projectValidationIssue(issue, context);
                    return visible ? [visible] : [];
                })
              : shown.issues;
    const message =
        policy !== "projected"
            ? shown.message
            : kind === "ValidationFailed"
              ? "Submission failed validation."
              : kind === "InvalidRequest"
                ? "The request is invalid."
                : kind === "InvalidResponse"
                  ? "The source returned an invalid response."
                  : kind === "Unauthenticated"
                    ? "Authentication is required."
                    : kind === "Forbidden"
                      ? "This operation is not permitted."
                      : kind === "NotFound"
                        ? "Resource not found."
                        : kind === "RateLimited"
                          ? "Too many requests. Try again later."
                          : kind === "NotImplemented"
                            ? "This operation is not implemented."
                            : "The operation could not be completed.";
    return new BackendError({
        operation: error.operation,
        kind,
        message,
        issues: issues?.length ? issues : undefined,
        retryable: error.retryable,
        actionOutcome: error.actionOutcome,
        retryAfterMs: error.retryAfterMs,
    });
}
export type UnauthenticatedError = BackendError<"Unauthenticated">;

/** Schema diagnostics retain paths without echoing input values or internal schemas. */
export function schemaValidationIssues(error: Schema.SchemaError): readonly ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    function visit(issue: SchemaIssue.Issue, path: readonly (string | number)[]): void {
        switch (issue._tag) {
            case "Pointer":
                return visit(issue.issue, [...path, ...issue.path.filter((key) => typeof key !== "symbol")]);
            case "Encoding":
                return visit(issue.issue, path);
            case "Composite":
            case "AnyOf":
                if (issue.issues.length) return issue.issues.forEach((child) => visit(child, path));
                break;
            case "Filter": {
                // Only a filter compiled from an ontology check carries
                // configured diagnostics. Arbitrary schema messages can
                // contain private values and must never be forwarded.
                const configured = checkDetails(issue.filter);
                if (
                    !configured ||
                    (configured.code === undefined &&
                        configured.message === undefined &&
                        !configured.path?.length)
                )
                    return visit(issue.issue, path);
                issues.push({
                    path: [...path, ...(configured.path ?? [])],
                    category: "custom",
                    source: "parameter",
                    ...(configured.code !== undefined && { code: configured.code }),
                    message: configured.message ?? "Enter a valid value.",
                    messageSource: configured.message === undefined ? "standard" : "configured",
                });
                return;
            }
        }
        const required = issue._tag === "MissingKey";
        issues.push({
            path,
            category: "input",
            code: required ? "required" : "type",
            source: "parameter",
            message: required ? "A value is required." : "Enter a valid value.",
            messageSource: "standard",
        });
    }
    visit(error.issue, []);
    return issues;
}
