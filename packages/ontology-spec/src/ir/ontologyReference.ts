import { TypeDef as Type } from "./generated/builders.js";
export const moduleReferenceType = () =>
    Type.struct([
        { name: "name", displayName: "name", type: Type.string({}) },
        { name: "release", displayName: "release", type: Type.string({}) },
        { name: "generation", displayName: "generation", type: Type.integer() },
    ]);

// Keep provider selections outside the guest's argument namespace. Different
// modules below a single reference can each have their own selected provider.
export const moduleInput = (id: string) => JSON.stringify(["module", id]);

export function referenceTarget<const Id extends string>(target: Id | { readonly id?: Id }): Id {
    const id = typeof target === "string" ? target : target.id;
    if (!id || id.trim() !== id) throw new TypeError("An ontology reference requires a stable ontology ID.");
    return id;
}
