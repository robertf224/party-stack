import { interestKey, objectDocument, type QueryWrites } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { contains, field, or, type Filter, type Key } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import type { BackendError } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { OntologyStorageError, TablesService } from "@party-stack/ontology-storage/tables";

export const interestsIndex = { name: "interests", field: field("interests"), multiEntry: true } as const;

/** A single write hook and a durable inverted index for all waiting queries
 * in this partition. No scan over the number of idle subscribers. */
export function observeInterests(
    owner: OwnedBackendService,
    tables: TablesService,
    find: (where: Filter) => Effect.Effect<readonly { key: Key }[], BackendError | OntologyStorageError>,
    mark: (id: string, writes: QueryWrites) => Effect.Effect<void, BackendError | OntologyStorageError>
) {
    const all = objectDocument(owner.storage.ir.objectTypes.map((o) => objectSubset(o.name)));
    return owner.storage.observeWrites(all, {
        tables,
        inTransaction: (writes) =>
            Effect.gen(function* () {
                const tokens = new Set<string>(["*"]);
                for (const { objectType, key } of writes) {
                    tokens.add(interestKey(objectType));
                    tokens.add(interestKey(objectType, key));
                }
                const ids = new Set<string>();
                const keys = [...tokens];
                for (let i = 0; i < keys.length; i += 64) {
                    const terms = keys.slice(i, i + 64).map((key) => contains(interestsIndex.field, key));
                    const matches = yield* find(terms.length === 1 ? terms[0]! : or(...terms));
                    for (const { key } of matches) ids.add(String(key));
                }
                for (const id of ids) yield* mark(id, writes);
            }),
    });
}
