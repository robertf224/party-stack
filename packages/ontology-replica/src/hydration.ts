import {
    compileSubscription,
    objectSubset,
    resolveSubsetSnapshot,
} from "@party-stack/ontology-backend/subset";
import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { replicaController } from "./internal.js";
import type { ReplicaService } from "./service.js";
import type { BackendSnapshot } from "@party-stack/ontology-backend";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

interface Frame {
    binding: string;
    subset: CompiledSubset;
    snapshot: BackendSnapshot;
}
const codec = Table.make<Frame>({ name: "replica-hydration" });
const hash = (text: string) => digestBytesSync(new TextEncoder().encode(text));
export const hydrationBinding = (
    sourceId: string,
    signature: string,
    access: string | undefined,
    scope: string | undefined
) => hash(JSON.stringify([1, sourceId, signature, access, scope]));
export const encodeHydration = (frame: Frame) => {
    const data = codec.encode(frame);
    return JSON.stringify([hash(data), data]);
};

// Corruption and mixups are cache misses. This checksum is not authentication.
// Only hydrate from the same trusted response as the application itself.
export const decodeHydration = Effect.fnUntraced(function* (
    text: string,
    binding: string,
    ir: OntologyIR,
    context?: Record<string, unknown>
) {
    const { subset, snapshot } = yield* Effect.try(() => {
        const [checksum, data] = JSON.parse(text) as [unknown, string];
        if (typeof data !== "string" || hash(data) !== checksum)
            throw new Error("Unreadable hydration frame");
        const frame = codec.decode(data);
        if (frame.binding !== binding || !frame.snapshot.complete || frame.snapshot.fulfilledSubset)
            throw new Error("Hydration frame mismatch");
        return frame;
    });
    return yield* resolveSubsetSnapshot(ir, objectSubset(subset.objectType, subset.query), snapshot, context);
});

/**
 * Export one previously read, confirmed whole-object selection for another
 * replica of the same source, definition and access scope. A projection,
 * speculative parent, or incomplete cache yields no frame. Never export a
 * broader scan just because a query happened to load it.
 *
 * This is a data export. Use only for a trusted page and a query whose entire
 * objects are appropriate to include in that page.
 */
export const dehydrateReplica = Effect.fn("Replica.dehydrate")(function* (
    replica: ReplicaService,
    document: QueryDocument
) {
    const result = yield* compileSubscription(replica.ir, document, replica.context).pipe(Effect.option);
    if (result._tag === "None" || result.value.subsets.length !== 1) return;
    const subset = result.value.subsets[0]!;
    if (subset.query?.offset || subset.query?.after || subset.query?.limit !== undefined) return;
    return yield* replicaController(replica).dehydrate(subset);
});
