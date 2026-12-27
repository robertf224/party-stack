import { queryHandler } from "@party-stack/ontology-backend";
import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Stream } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";

// A backend that throws (a defect) instead of failing with a `BackendError` would
// otherwise skip the replica's failure handling: a reader or pass dies, a load's
// cleanup reports success, or the outbox worker stops for good. Every request the
// replica makes fails with `Internal` instead. Subscriptions (subset watches, the
// change watch and delivery) run under `superviseWatch`, which already does this.
const crashed = (operation: string, defect: unknown, actionOutcome?: "unknown") =>
    new BackendError({
        operation,
        kind: "Internal",
        message: "The backend failed unexpectedly.",
        retryable: false,
        cause: defect,
        // An action that crashed mid-dispatch may have committed.
        ...(actionOutcome ? { actionOutcome } : {}),
    });

const guard = <A>(
    operation: string,
    request: () => Effect.Effect<A, BackendError>,
    actionOutcome?: "unknown"
): Effect.Effect<A, BackendError> =>
    Effect.suspend(request).pipe(
        Effect.catchDefect((defect) => Effect.fail(crashed(operation, defect, actionOutcome)))
    );

/** Wraps a backend so that defects in its requests become `Internal` failures. */
export const guardBackend = (backend: OntologyBackendService): OntologyBackendService => ({
    ...backend,
    ...(backend.maintenance && { maintenance: guard("maintenance", () => backend.maintenance!) }),
    query: queryHandler(
        (document, options) => guard("query", () => backend.query(document, options)),
        (subset, settings) => guard("loadSubset", () => backend.query(subset, settings))
    ),

    ...(backend.resolveActionParameters && {
        resolveActionParameters: (name, parameters) =>
            guard("resolveActionParameters", () => backend.resolveActionParameters!(name, parameters)),
    }),
    ...(backend.validateAction && {
        validateAction: (name, parameters, options) =>
            guard("validateAction", () => backend.validateAction!(name, parameters, options)),
    }),
    applyAction: (invocation) => guard("applyAction", () => backend.applyAction(invocation), "unknown"),
    executeFunction: (...call) => guard("executeFunction", () => backend.executeFunction(...call)),
    ...(backend.streamFunction && {
        streamFunction: (...args) =>
            Stream.suspend(() => backend.streamFunction!(...args)).pipe(
                Stream.catchDefect((defect) => Stream.fail(crashed("streamFunction", defect)))
            ),
    }),
    ...(backend.changes && {
        changes: {
            ...backend.changes,
            pull: (options) => guard("changes.pull", () => backend.changes!.pull(options)),
        },
    }),
});
