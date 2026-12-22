import { defineOntology, Type } from "@party-stack/ontology-spec";
import { makeFoundryBackend } from "../backend.js";
import { createFoundryUsersIntegration } from "./createFoundryUsersIntegration.js";
import { foundryUserObjectType } from "./foundryUser.js";

export const foundryAdminOntology = defineOntology({
    types: [],
    objectTypes: [foundryUserObjectType],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    context: {
        type: Type.struct({
            fields: [
                {
                    name: "userId",
                    displayName: "User ID",
                    type: Type.objectReference({
                        objectType: "FoundryUser",
                    }),
                },
            ],
        }),
        partition: [["userId"]],
    },
});

export function makeFoundryAdminBackend(
    options: Omit<Parameters<typeof makeFoundryBackend>[0], "ir" | "users">
) {
    return makeFoundryBackend({
        ...options,
        ir: foundryAdminOntology,
        users: createFoundryUsersIntegration({ objectType: "FoundryUser" }),
    });
}
