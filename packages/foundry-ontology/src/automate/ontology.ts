import { schema as s } from "@party-stack/ontology-spec";

/** A folder of native monitors. Foundry assigns the ID on creation. A
 * module's desired key stays in the deployment plan, outside this request.
 * Nothing here installs a local action program or a second scheduler. */
export const foundryAutomateOntology = s.ontology({
    id: "party-stack.foundry.automate",
    objectTypes: {
        Automation: s.objectType({
            id: "party-stack.foundry.Automation",
            primaryKey: "id",
            title: "title",
            lifecycle: { create: "createAutomation" },
            properties: { id: s.string(), title: s.string(), subscription: s.subscription() },
        }),
    },
    actionTypes: {
        createAutomation: s.actionType({
            id: "party-stack.foundry.createAutomation",
            parameters: { title: s.string(), definition: s.subscriptionDefinition() },
            returnType: s.string(),
        }),
    },
});
