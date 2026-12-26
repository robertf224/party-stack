export function referenceTarget<const Id extends string>(target: Id | { readonly id?: Id }): Id {
    const id = typeof target === "string" ? target : target.id;
    if (!id || id.trim() !== id) throw new TypeError("An ontology reference requires a stable ontology ID.");
    return id;
}
