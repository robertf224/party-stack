import type { OntologyIR } from "./ir/generated/types.js";

export type ReadonlyDeep<T> = T extends (...args: never[]) => unknown
    ? T
    : T extends readonly (infer Element)[]
      ? readonly ReadonlyDeep<Element>[]
      : T extends object
        ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> }
        : T;

export type MutableDeep<T> = T extends (...args: never[]) => unknown
    ? T
    : T extends readonly (infer Element)[]
      ? Array<MutableDeep<Element>>
      : T extends object
        ? { -readonly [K in keyof T]: MutableDeep<T[K]> }
        : T;

/** Preserve literal names for raw IR tooling. Use schema.ontology for a typed SDK contract. */
export function defineOntology<const Ontology extends ReadonlyDeep<OntologyIR>>(
    ontology: Ontology
): MutableDeep<Ontology> {
    return ontology as MutableDeep<Ontology>;
}
