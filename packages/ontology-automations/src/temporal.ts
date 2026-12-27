import { objectDocument, queryObjectTypes } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { RuntimeError } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import type { AutomationQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

/** Resolve now exactly once per read. Watches cover the underlying objects,
 * including future matches that are absent from today's answer. */
export function planRead<Row>(
    backend: OntologyBackendService,
    ir: OntologyIR,
    document: QueryDocument,
    project: (value: Record<string, unknown>) => readonly Row[]
) {
    const temporal = planTemporalQuery(document);
    const read = (query: QueryDocument): AutomationQuery<Row>["read"] =>
        backend.query(query).pipe(Effect.map((value) => ({ rows: project(value) })));
    if (!temporal) return { read: read(document), targeted: read, watch: document };
    const dependencies = queryObjectTypes(ir, temporal.at(0));
    return {
        read: Effect.gen(function* () {
            const ms = yield* Clock.currentTimeMillis;
            const result = yield* backend.query(temporal.at(ms));
            const { visible, next } = yield* Effect.try({
                try: () => temporal.unpack(result, ms),
                catch: (cause) => new RuntimeError({ operation: "automation.boundary", cause }),
            });
            return { rows: project(visible), next };
        }),
        watch: dependencies?.length
            ? objectDocument(dependencies.map((type) => objectSubset(type)))
            : undefined,
    };
}
