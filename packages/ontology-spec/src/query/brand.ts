/**
 * Applications and SDKs can bundle independent copies of the query builder.
 * Share a versioned prototype tag across those copies. Object spreads and IR
 * serialization must leave it behind, even when spreading a row expression.
 */
export function queryBrand<T extends object>(prototype: T, name: string) {
    const tag = Symbol.for(`@party-stack/ontology-spec/query/v1/${name}`);
    Object.defineProperty(prototype, tag, { value: true });
    return (value: unknown): value is T => typeof value === "object" && value !== null && tag in value;
}
