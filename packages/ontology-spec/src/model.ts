export type OntologyObject = Record<string, unknown>;

export interface OntologyDefinition {
    context?: Record<string, unknown>;
    objectTypes: Record<string, OntologyObject>;
    /** Each object type's links by name. Generated types include it; older ones may not. */
    links?: Record<string, Record<string, { objectType: string; cardinality: "one" | "many" }>>;
    actionTypes: Record<
        string,
        {
            parameters: Record<string, unknown>;
            /** SDK input convenience; persisted/protocol parameters remain handle-only. */
            inputParameters?: Record<string, unknown>;
            returnType?: unknown;
        }
    >;
    functions: Record<
        string,
        {
            parameters: Record<string, unknown>;
            /** The default return type when the function takes a type argument. */
            returnType: unknown;
            /** The parameter the caller passes the return type in, like a generic's type argument. */
            returnTypeArgument?: string;
        }
    >;
}
