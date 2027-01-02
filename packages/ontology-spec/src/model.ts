export type OntologyObject = Record<string, unknown>;

export interface OntologyDefinition {
    context?: Record<string, unknown>;
    objectTypes: Record<string, { primaryKey: string; properties: OntologyObject }>;
    /** Each object type's links by name. Generated types include it; older ones may not. */
    linkTypes?: Record<string, Record<string, { objectType: string; cardinality: "one" | "many" }>>;
    actionTypes: Record<
        string,
        {
            parameters: Record<string, unknown>;
            /** Direct object reference targets. Keys remain scalar SDK inputs. */
            objectParameters?: Record<string, string>;
            /** SDK input convenience; persisted/protocol parameters remain handle-only. */
            inputParameters?: Record<string, unknown>;
            /** Literal codes explicitly declared on action checks. */
            errorCode?: string;
            returnType?: unknown;
        }
    >;
    functions: Record<
        string,
        {
            parameters: Record<string, unknown>;
            /** SDK callers may supply files while handlers and the protocol use handles. */
            inputParameters?: Record<string, unknown>;
            /** Stream functions use the item type for returnType. */
            stream?: true;
            returnType: unknown;
        }
    >;
}

/** Public object values exclude the schema metadata around them. */
export type ObjectOf<
    M extends OntologyDefinition,
    N extends keyof M["objectTypes"],
> = M["objectTypes"][N]["properties"];
export type PrimaryKeyOf<M extends OntologyDefinition, N extends keyof M["objectTypes"]> = ObjectOf<
    M,
    N
>[M["objectTypes"][N]["primaryKey"] & keyof ObjectOf<M, N>];
export type ParametersOf<
    M extends OntologyDefinition,
    N extends keyof M["actionTypes"],
> = M["actionTypes"][N]["parameters"];

/** Domain rejections are a subset of validation failures. Transport errors,
 * missing inputs and provider diagnostics have their own open vocabulary. */
export type ActionErrorCode<
    M extends OntologyDefinition,
    N extends keyof M["actionTypes"],
> = M["actionTypes"][N] extends { errorCode: infer C extends string } ? C : never;
