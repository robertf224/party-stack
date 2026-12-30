import { queryHandler, requestBudget, type RequestBudget } from "@party-stack/ontology-backend";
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

// Hand-written bindings also share capacity across replicas. A source id
// describes data identity, not the transport or the account using it.
const defaults = new WeakMap<OntologyBackendService, RequestBudget>();
export function requestsFor(backend: OntologyBackendService) {
    const current = backend.requestBudget ?? defaults.get(backend);
    if (current) return current;
    const created = requestBudget();
    defaults.set(backend, created);
    return created;
}

/** Only finite provider calls take permits. Streams must not retain a slot
 * for their lifetime. Dispatch acquires around the timed attempt in the
 * engine, so waiting for capacity cannot turn into an unknown commit. */
export function guardBackend(
    backend: OntologyBackendService,
    requests = requestsFor(backend)
): OntologyBackendService {
    const read = <A>(operation: string, request: () => Effect.Effect<A, BackendError>) =>
        requests.run(guard(operation, request));
    return {
        ...backend,
        // These reads already enter the upstream queue. A child must have
        // independent capacity while waiting on a cache miss, including the
        // background limiter. Writes still go straight to the upstream queue.
        requestBudget: { ...requestBudget(requests.concurrency), dispatch: requests.dispatch },
        ...(backend.check && {
            check: (document) => {
                const check = backend.check!(document);
                return check && { ...check, version: requests.run(check.version) };
            },
        }),
        ...(backend.maintenance && { maintenance: guard("maintenance", () => backend.maintenance!) }),
        query: queryHandler(
            (document, options) => read("query", () => backend.query(document, options)),
            (subset, settings) => read("loadSubset", () => backend.query(subset, settings))
        ),

        ...(backend.resolveActionParameters && {
            resolveActionParameters: (name, parameters) =>
                read("resolveActionParameters", () => backend.resolveActionParameters!(name, parameters)),
        }),
        ...(backend.validateAction && {
            validateAction: (name, parameters, options) =>
                read("validateAction", () => backend.validateAction!(name, parameters, options)),
        }),
        applyAction: (invocation) => guard("applyAction", () => backend.applyAction(invocation), "unknown"),
        executeFunction: (...call) => read("executeFunction", () => backend.executeFunction(...call)),
        ...(backend.streamFunction && {
            streamFunction: (...args) =>
                Stream.suspend(() => backend.streamFunction!(...args)).pipe(
                    Stream.catchDefect((defect) => Stream.fail(crashed("streamFunction", defect)))
                ),
        }),
        ...(backend.changes && {
            changes: {
                ...backend.changes,
                pull: (options) => read("changes.pull", () => backend.changes!.pull(options)),
            },
        }),
    };
}
