import { schema as s } from "@party-stack/ontology";
import { queryBuilder } from "@party-stack/ontology/query";

// This is the entire contract granted to the sandbox. The publisher, device
// preferences and the visitor's other apps have independent bindings.
const observation = { id: s.string(), heard: s.string(), time: s.integer() };
export const journal = s.ontology({
    id: "daybreak-listening-journal",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Observation: s.objectType({ primaryKey: "id", properties: observation }) },
    actionTypes: ({ createObject }) => ({
        record: s.actionType({
            parameters: observation,
            program: (args) => [createObject("Observation", args)],
        }),
    }),
});
export type Journal = typeof journal.Type;
export const observations = queryBuilder<Journal>().from({ observation: "Observation" });
