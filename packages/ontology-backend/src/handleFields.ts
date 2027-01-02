import { handleTypes } from "@party-stack/ontology-spec/utils";
import { collectReferences, type Key } from "@party-stack/ontology-storage";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** Bulk appends already have the canonical row. A later mutation to the
 * same object replaces this entry, invalidating the earlier value. */
export interface ChangeTarget {
    readonly objectType: string;
    readonly key: Key;
    readonly kind: "put" | "delete";
    readonly value?: Record<string, unknown>;
}

/** Follow exactly the declared paths used for issuing and checking handles.
 * Compile the property filter once so unrelated writes do no traversal. */
export function handleFields(
    ir: OntologyIR,
    kind: "subscription" | "ontologyReference",
    targets?: ReadonlyMap<string, unknown>
) {
    const fields = new Map<
        string,
        (row?: Record<string, unknown>) => {
            item: unknown;
            path: readonly (string | number)[];
        }[]
    >();
    if (targets?.size === 0) return fields;
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    for (const type of ir.objectTypes) {
        const properties = type.properties.filter((p) =>
            Array.from(handleTypes(p.type, types)).some(
                (h) =>
                    h.kind === kind &&
                    (h.kind !== "ontologyReference" ||
                        !targets ||
                        h.value.ontology === undefined ||
                        targets.has(h.value.ontology))
            )
        );
        if (!properties.length) continue;
        fields.set(type.name, (row) =>
            row
                ? properties.flatMap(({ type, name }) =>
                      collectReferences(
                          ir,
                          type,
                          row[name],
                          (t, item, path) => (t.kind === kind ? { item, path } : undefined),
                          [name]
                      )
                  )
                : []
        );
    }
    return fields;
}
