import { liveQueryHandler } from "@party-stack/ontology-backend";
import { objectExecutor, makeOntologyBackend, objectRead } from "@party-stack/ontology-backend";
import { queryObjectTypes, retainQueryDemand } from "@party-stack/ontology-backend/query";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Effect, Stream } from "effect";
import { guardBackend } from "./guardBackend.js";
import type { ReplicaService } from "./engine.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Scope } from "effect";

/** Read cache only: upstream writes never enter this replica's outbox. Each
 * request acquires the replica's shared demand; the replica config owns idle retention.
 * Bind one instance to a trusted upstream identity, then authorize/project each read.
 */
export const makeCachedProxy = Effect.fn("OntologyProxy.make")(function* (options: {
    readonly replica: ReplicaService;
    readonly backend: OntologyBackendService;
    readonly eager?: readonly ObjectSubset[];
    readonly confirmed?: boolean;
    readonly context?: Record<string, unknown>;
}): Effect.fn.Return<OntologyBackendService, BackendError, Scope.Scope> {
    const eager = yield* Effect.forEach(options.eager ?? [], (subset) =>
        compileObjectSubset(options.replica.ir, subset)
    );
    for (const subset of eager) yield* options.replica.demand(subset);
    for (const subset of eager) yield* options.replica.syncSubset(subset);
    const state = options.replica.proxyInvalidation;
    const repairInvalidation = Effect.fnUntraced(function* () {
        const generation = state.writeGeneration;
        if (generation <= state.invalidatedGeneration) return;
        yield* options.replica.invalidate(state.dirtyTypes);
        state.invalidatedGeneration = Math.max(state.invalidatedGeneration, generation);
        if (generation === state.writeGeneration) state.dirtyTypes = [];
    });
    const {
        supports,
        execute: upstreamQuery,
        liveQuery: _liveQuery,
        speculative: _parent,
        changes,
        watch,
        check,
        ...upstream
    } = guardBackend(options.backend);
    // Upstream can wake a reader before its edit reaches this replica. Keep
    // that wake for cold queries, and wake again after the local commit. A
    // proxy watch is an invalidation hint, never an out-of-order upstream delta.
    const observe = Effect.fnUntraced(function* (
        remote: Effect.Effect<Stream.Stream<unknown, BackendError>, BackendError, Scope.Scope>
    ) {
        const local = yield* options.replica.visibleChanges;
        const events = yield* remote;
        return Stream.merge(events.pipe(Stream.as(undefined)), local, { haltStrategy: "either" });
    });
    // Keep scalar projections on a single collection next to its cached rows,
    // even if the source can also evaluate the expressions. A grouped or
    // correlated result can be much smaller than its underlying collections.
    const forward = (doc: Parameters<NonNullable<typeof supports>>[0]) => {
        if (options.confirmed === false || !supports) return false;
        if (doc.select.length !== 1) return false;
        const root = doc.select[0]!;
        if (root.kind !== "sub") return false;
        const q = root.value.query;
        return (
            !!(
                q.groupBy ||
                q.select.some((s) => s.kind === "sub") ||
                (q.where && (queryObjectTypes(options.replica.ir, doc)?.length ?? 0) > 1)
            ) && supports(doc).execute === "exact"
        );
    };
    return makeOntologyBackend({
        ...upstream,
        // The cache answers object scans itself. A committed aggregate or
        // join can stay together at the upstream without pulling every row.
        // Never skip a local speculative overlay by forwarding such a read.
        supports: (document) => ({
            execute: objectRead(document) ? "exact" : forward(document) ? "exact" : "unsupported",
            watch: watch && (supports?.(document).watch ?? "exact") === "exact" ? "exact" : "unsupported",
        }),
        execute: (document, settings) => {
            if (settings.coverage)
                return objectExecutor(
                    Effect.fn("OntologyProxy.loadSubset")((request) =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const subset = yield* compileObjectSubset(options.replica.ir, request);
                                yield* retainQueryDemand(options.replica.demand(subset));
                                // Refresh coordinates with the replica's existing loop and repairs demand
                                // before serving. Reads use confirmed rows, never a proxy prediction.
                                yield* repairInvalidation();
                                yield* options.replica.syncSubset(subset);
                                return yield* options.replica.snapshotSubset(
                                    { ...subset, query: subset.query ?? {} },
                                    options.confirmed ?? true
                                );
                            })
                        )
                    )
                )(document, settings);
            return forward(document) ? upstreamQuery(document, settings) : undefined;
        },
        watch:
            watch &&
            ((document) => {
                const registration = watch(document);
                return registration && observe(registration);
            }),
        changes: changes && {
            ...changes,
            watch: changes.watch && observe(changes.watch),
        },
        // A version sample can also precede the commit. Keep an unknown
        // version unknown, so the normal unconditional refresh still runs.
        check:
            check &&
            ((document) => {
                const source = check(document);
                return (
                    source && {
                        intervalMs: source.intervalMs,
                        version: Effect.flatMap(source.version, (token) =>
                            token === undefined
                                ? Effect.succeed(undefined)
                                : Effect.map(options.replica.readVisibleRevision, (revision) =>
                                      JSON.stringify([token, revision])
                                  )
                        ),
                    }
                );
            }),
        ir: options.replica.ir,
        context: options.context,
        name: `cached:${options.backend.name}`,
        liveQuery: liveQueryHandler(undefined, {
            open: (query, { delivery: { policy, resume } }) =>
                options.replica.subscribe(query, policy, resume),
            acknowledge: { committed: (position) => options.replica.acknowledgeDelivery(position, false) },
        }),

        applyAction: Effect.fn("OntologyProxy.applyAction")(function* (invocation) {
            const receipt = yield* options.backend.applyAction(invocation);
            const affected =
                receipt.affectedComplete === false || receipt.affected === undefined
                    ? undefined
                    : receipt.affected.map((target) => target.objectType);
            state.dirtyTypes =
                affected === undefined || state.dirtyTypes === undefined
                    ? undefined
                    : [...new Set([...state.dirtyTypes, ...affected])];
            state.writeGeneration++;
            // Preserve the successful outcome even if cache IO fails. A dirty generation
            // forces the next read to retry invalidation before serving retained coverage.
            yield* repairInvalidation().pipe(
                Effect.catch((error) => Effect.logWarning("Proxy cache repair failed", { kind: error.kind }))
            );
            return receipt;
        }),
    });
});
