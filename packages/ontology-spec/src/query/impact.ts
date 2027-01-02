import type { OntologyIR } from "../ir/generated/types.js";

const names = new WeakMap<OntologyIR, ReadonlySet<string>>();
function typeNames(ir: OntologyIR) {
    let known = names.get(ir);
    if (!known) {
        known = new Set(ir.objectTypes.map((type) => type.name));
        names.set(ir, known);
    }
    return known;
}

/** Account for every row that can influence a validated policy fragment,
 * including empty predicate reads. Shared by live invalidation and dispatch. */
export function queryImpact(ir: OntologyIR, fragment: unknown) {
    let perKey = true;
    const occurrences = new Map<string, number>();
    const types = typeNames(ir);
    const dependencies = new Set<string>();
    let external = false;
    function visit(value: unknown): void {
        if (!value || typeof value !== "object") return;
        if ("kind" in value && value.kind === "literal") return;
        if (("ontology" in value && value.ontology) || ("kind" in value && value.kind === "metadata"))
            external = true;
        if (
            ("kind" in value && value.kind === "lookup") ||
            ("link" in value && typeof value.link === "string") ||
            ("cardinality" in value && value.cardinality === "one") ||
            ("page" in value && value.page) ||
            ("groupBy" in value && value.groupBy)
        )
            perKey = false;
        // A lookup's target is determined by expression typing. Conservatively
        // include every local type until dependency analysis tracks those types.
        if ("kind" in value && value.kind === "lookup") for (const type of types) dependencies.add(type);
        if ("objectType" in value && typeof value.objectType === "string" && types.has(value.objectType)) {
            occurrences.set(value.objectType, (occurrences.get(value.objectType) ?? 0) + 1);
            dependencies.add(value.objectType);
        }
        if ("link" in value && typeof value.link === "string")
            for (const link of ir.linkTypes)
                if (link.source.name === value.link || link.target.name === value.link) {
                    dependencies.add(link.source.objectType);
                    dependencies.add(link.target.objectType);
                }
        for (const child of Object.values(value)) {
            if (Array.isArray(child)) child.forEach(visit);
            else visit(child);
        }
    }

    visit(fragment);
    return { perKey, occurrences, dependencies, external };
}
