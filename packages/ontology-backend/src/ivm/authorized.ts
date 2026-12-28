import { Effect } from "effect";
import { policyProperties, policyView } from "../policy.js";
import { affected } from "../policy/changes.js";
import { grantImpact, grantKeyLimit } from "../policy/planner.js";
import { queryObjectTypes } from "../query.js";
import type { BackendError } from "../errors.js";
import type { OwnedStorageService } from "../owned.js";
import type { QueryReader } from "../query.js";
import type { QueryMaintenance } from "./committed.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

/** Authorized selection over an owned store. Validate caller queries against
 * the public definition, then evaluate grants against the private one. */
export interface Projection {
    readonly ir: OntologyIR;
    readonly context: Record<string, unknown>;
    readonly visible: OntologyIR;
    readonly visibleContext?: Record<string, unknown>;
}

/** The private journal and query maintenance use the same proof for narrowing
 * changes to visible row identities. A grant transfer touches the children
 * even if they didn't change. An unproven restriction forces a new snapshot. */
export function maintainAuthorizedQuery(
    storage: Pick<OwnedStorageService, "read">,
    projection: Projection
): QueryMaintenance {
    return maintainProjectedQuery(
        (document, read) =>
            storage.read((tx) => read({ ir: projection.ir, ...tx }), { ir: projection.visible, document }),
        projection
    );
}

/** Use the same grant analysis for a single transaction and a set of
 * independent authorized readers. The latter has no shared revision. */
export function maintainProjectedQuery(
    withReader: <A>(
        document: QueryDocument,
        read: (reader: QueryReader) => Effect.Effect<A, BackendError>
    ) => Effect.Effect<A, BackendError>,
    projection: Projection
): QueryMaintenance {
    const { ir, context, visible, visibleContext } = projection;
    const properties = policyProperties(ir);
    return (document, compile) => {
        const names = queryObjectTypes(visible, document);
        // Dynamic masks need the evaluator's per-expression field check.
        if (
            !names?.every((name) => {
                const allowed = properties.guaranteed.get(name);
                return (
                    allowed &&
                    visible.objectTypes
                        .find((t) => t.name === name)
                        ?.properties.every((p) => allowed.has(p.name))
                );
            })
        )
            return () => Effect.succeed(undefined);
        const maintain = compile({ ir: visible, context: visibleContext });
        const plans = names.map((name) => ({ name, impact: grantImpact(ir, name) }));
        return (changes) =>
            withReader(document, (raw) =>
                Effect.gen(function* () {
                    const writes = yield* changes;
                    const view = yield* policyView(raw, context);
                    const reader = { ir: visible, loadSubset: view.tx.loadSubset };
                    if (writes === null) return yield* maintain(reader, null);
                    const dirty = new Map<string, Set<Key>>();
                    for (const { objectType, key } of writes) {
                        const keys = dirty.get(objectType) ?? new Set<Key>();
                        keys.add(key);
                        dirty.set(objectType, keys);
                    }
                    const changed = [];
                    for (const { name, impact } of plans) {
                        if (!impact.types.some((t) => dirty.has(t))) continue;
                        const part = yield* affected(raw, context, name, impact, dirty, 0, grantKeyLimit);
                        if (!part) return yield* maintain(reader, null);
                        for (const key of part.keys) changed.push({ objectType: name, key });
                    }
                    return yield* maintain(reader, changed);
                })
            );
    };
}
