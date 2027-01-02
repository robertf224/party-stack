import { adapter, schema as s } from "@party-stack/ontology-spec";

/** Scope administrative access to the same (source RID, origin) pairs
 * reviewed in the release. Two sources can have different credentials for
 * exactly the same origin. */
export interface FoundrySource {
    readonly rid: string;
    readonly origin: string;
}

export const foundryConnectivityOntology = s.ontology({
    id: "party-stack.foundry.connectivity",
    objectTypes: {
        Source: s.objectType({
            primaryKey: "rid",
            properties: {
                rid: s.string(),
                origin: s.string(),
                policyRids: s.list(s.string()),
                exportsEnabled: s.boolean(),
                repositoryImportsEnabled: s.boolean(),
                // The deploy target resolves this property as a native code
                // import. Reading settings must never mint a usable grant.
                access: s.optional(s.egressReference("https")),
            },
        }),
    },
    actionTypes: ({ objectReference }) => ({
        setSourceEgressPolicies: s.actionType({
            parameters: {
                source: objectReference("Source"),
                expected: s.list(s.string()),
                policies: s.list(s.string()),
            },
        }),
        setSourceRepositoryImports: s.actionType({
            parameters: { source: objectReference("Source"), enabled: s.boolean() },
        }),
        setSourceExports: s.actionType({
            parameters: { source: objectReference("Source"), enabled: s.boolean() },
        }),
    }),
});

export const foundrySources = adapter(foundryConnectivityOntology, "foundry.connectivity");
