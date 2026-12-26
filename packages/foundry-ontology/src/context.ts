import { Type, type OntologyIR } from "@party-stack/ontology-spec";

export const FOUNDRY_CURRENT_USER_CONTEXT_FIELD = "user";

/** Foundry's currentUser action argument is the authenticated provider subject ID. */
export const foundryContext = {
    type: Type.struct({
        fields: [{ name: FOUNDRY_CURRENT_USER_CONTEXT_FIELD, displayName: "User ID", type: Type.string({}) }],
    }),
} satisfies NonNullable<OntologyIR["context"]>;
