import { BackendError } from "@party-stack/ontology-backend";
import { Redacted, Schema } from "effect";

/** Never turn an incomplete or inconsistent provider response into a
 * successful empty query. A replica may persist that absence as coverage. */
export function invalidResponse(operation: string, cause?: unknown) {
    return new BackendError({
        operation,
        kind: "InvalidResponse",
        message: "Foundry returned an inconsistent response.",
        retryable: false,
        ...(cause !== undefined && { cause: Redacted.make(cause) }),
    });
}

export function decodeResponse<A>(operation: string, schema: Schema.Decoder<A>, value: unknown): A {
    try {
        return Schema.decodeUnknownSync(schema)(value);
    } catch (cause) {
        throw invalidResponse(operation, cause);
    }
}
