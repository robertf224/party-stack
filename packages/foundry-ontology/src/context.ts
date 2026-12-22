import { Type, type OntologyIR } from "@party-stack/ontology-spec";

export const FOUNDRY_CURRENT_USER_CONTEXT_FIELD = "userId";

/** Foundry's currentUser action argument is the authenticated provider subject ID. */
export const foundryContext = {
    type: Type.struct({
        fields: [{ name: FOUNDRY_CURRENT_USER_CONTEXT_FIELD, displayName: "User ID", type: Type.string({}) }],
    }),
    partition: [[FOUNDRY_CURRENT_USER_CONTEXT_FIELD]],
} satisfies NonNullable<OntologyIR["context"]>;
