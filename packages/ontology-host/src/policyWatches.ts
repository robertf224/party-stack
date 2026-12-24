import { policyDependencies } from "@party-stack/ontology-backend/policy";
import { objectDocument, planQueryPoll } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { Effect, Stream } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

/** Policy predicates can depend on objects outside the requested type. Observe
 * whole dependency types: the caller's filter is not a filter on access changes.
 */
export function policyWatches(backend: OntologyBackendService, ir: OntologyIR) {
    const dependencies = new Map<string, readonly ObjectSubset[]>();
    const subsets = (requested: ObjectSubset) => {
        const type = requested.from.source.objectType;
        const cached = dependencies.get(type);
        if (cached) return cached;
        const result = policyDependencies(ir, type).map((name) => objectSubset(name));
        if (ir.objectTypes.some((candidate) => candidate.name === type)) dependencies.set(type, result);
        return result;
    };
    return {
        watch: (requested: ObjectSubset) => {
            if (
                backend.changes?.watch &&
                (!backend.changes.objectTypes ||
                    subsets(requested).every((s) =>
                        backend.changes!.objectTypes!.includes(s.from.source.objectType)
                    ))
            )
                return backend.changes.watch;
            const watches = subsets(requested).map((subset) => {
                const document = objectDocument(subset);
                const watch = backend.watch?.(document);
                if (watch) return watch;
                const poll = planQueryPoll(backend, document);
                return poll?.checked ? poll.acquire : undefined;
            });
            // A partial watch would falsely claim to cover permission changes.
            if (watches.some((watch) => watch === undefined)) return undefined;
            return Effect.all(
                watches.filter((watch) => watch !== undefined),
                { concurrency: "unbounded" }
            ).pipe(
                Effect.map((streams) =>
                    // A dependency event can contain an unprojected row from a
                    // different type. Only the authorized re-read may return data.
                    streams
                        .map((stream) => stream.pipe(Stream.as(undefined)))
                        .reduce((a, b) => Stream.merge(a, b, { haltStrategy: "either" }))
                )
            );
        },
        refresh: (requested: ObjectSubset) => {
            const own = backend.refresh?.(requested);
            const intervals = subsets(requested).flatMap((subset) => {
                const interval =
                    backend.check?.(objectDocument(subset))?.intervalMs ??
                    backend.refresh?.(subset)?.pollIntervalMs;
                return typeof interval === "number" ? [interval] : [];
            });
            return intervals.length ? { ...own, pollIntervalMs: Math.min(...intervals) } : own;
        },
    };
}
