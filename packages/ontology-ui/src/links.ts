import { isRelatedFromForeignKeySource } from "@party-stack/ontology-spec/utils";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** A link followed from one object type, as the join it needs. */
export interface ResolvedLink {
    readonly from: string;
    readonly name: string;
    readonly to: string;
    /** `one` when each source row reaches at most one target row. */
    readonly cardinality: "one" | "many";
    /** The property on `from` compared with `toKey` on `to`. */
    readonly fromKey: string;
    readonly toKey: string;
}

export function resolveLink(
    ir: Pick<OntologyIR, "linkTypes" | "objectTypes">,
    from: string,
    name: string
): ResolvedLink {
    const primaryKey = (objectType: string) => {
        const type = ir.objectTypes.find((t) => t.name === objectType);
        if (!type) throw new Error(`Unknown object type ${JSON.stringify(objectType)}.`);
        return type.primaryKey;
    };
    for (const link of ir.linkTypes) {
        // The source holds the foreign key; following it reaches one target.
        if (isRelatedFromForeignKeySource(link, from, name))
            return {
                from,
                name,
                to: link.target.objectType,
                cardinality: "one",
                fromKey: link.foreignKey,
                toKey: primaryKey(link.target.objectType),
            };
        if (link.target.objectType === from && link.source.name === name)
            return {
                from,
                name,
                to: link.source.objectType,
                cardinality: link.cardinality === "many" ? "many" : "one",
                fromKey: primaryKey(from),
                toKey: link.foreignKey,
            };
    }
    throw new Error(`${from} has no link named ${JSON.stringify(name)}.`);
}
