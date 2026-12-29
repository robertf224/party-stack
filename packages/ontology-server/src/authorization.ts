import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import { projectOntologyBackend as project } from "@party-stack/ontology-host/projection";
import { Effect } from "effect";
import type { OntologyRpcRequest } from "./rpc.js";
import type { BoundOntology } from "@party-stack/ontology-host";

/** The backend has already authorized the caller. Keep administrative commands
 * and raw sessions off a public transport even when the underlying host supports them. */
export const authorizePublic = (backend: OntologyBackendService) => (request: OntologyRpcRequest) =>
    (backend.changes &&
        (request.operation === "PullChanges" ||
            request.operation === "WatchChanges" ||
            (request.operation === "LiveQuery" && !request.client) ||
            (request.operation === "AckDelivery" && request.kind === "committed"))) ||
    [
        "Describe",
        "Query",
        "Watch",
        "ApplyAction",
        "ValidateAction",
        "ResolveActionParameters",
        "ExecuteFunction",
        "ReadAttachment",
        "AttachmentMetadata",
        "Encrypt",
        "Decrypt",
    ].includes(request.operation)
        ? Effect.void
        : Effect.fail(
              new BackendError({
                  operation: request.operation,
                  kind: "NotFound",
                  message: "Resource not found.",
                  retryable: false,
                  actionOutcome: "not-committed",
              })
          );

/** Only an explicitly hosted, user-scoped parent can offer child delivery.
 * Never allow outbox administration or private sessions on raw providers. */
export const authorizeHosted = (view: BoundOntology, realtime: boolean) => {
    const ordinary = authorizePublic(view.backend);
    if (!realtime || !view.backend.speculative) return ordinary;
    return (request: OntologyRpcRequest) =>
        (request.operation === "System" && request.selection === "client") ||
        (request.operation === "LiveQuery" && request.client) ||
        (request.operation === "AckDelivery" && request.kind === "speculative") ||
        ["OpenClient", "Read", "Submit", "Acknowledge", "UpdateView"].includes(request.operation)
            ? Effect.void
            : ordinary(request);
};

export const projectOntologyBackend = Effect.fnUntraced(function* (...args: Parameters<typeof project>) {
    const view = yield* project(...args);
    return {
        backend: view.backend,
        ir: view.ir,
        context: view.context,
        authorize: authorizePublic(view.backend),
    };
});
