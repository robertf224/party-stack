import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { Redacted } from "effect";
import type { SalesforceError } from "@party-stack/salesforce-client";

/**
 * Report a Salesforce client failure as a `BackendError`. Salesforce's statuses and error codes
 * classify API errors, and an egress failure, such as a connection that needs signing in
 * again, is reported as the connection reported it.
 */
export const toBackendError =
    (operation: string) =>
    (error: SalesforceError): BackendError => {
        const reason = error.reason;
        switch (reason._tag) {
            case "ApiError":
                return classifyBackendFailure(operation, reason);
            case "TransportError":
                return classifyBackendFailure(operation, reason.cause ?? error);
            case "InvalidResponse":
                return new BackendError({
                    operation,
                    kind: "InvalidResponse",
                    message: "Salesforce returned an invalid response.",
                    retryable: false,
                    actionOutcome: "unknown",
                    cause: Redacted.make(error),
                });
            case "InvalidConfiguration":
                return new BackendError({
                    operation,
                    kind: "InvalidConfiguration",
                    message: reason.message,
                    retryable: false,
                    actionOutcome: "not-committed",
                    cause: Redacted.make(error),
                });
        }
    };
