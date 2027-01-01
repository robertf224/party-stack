import { schema as s } from "@party-stack/ontology-spec";
import { adapter } from "@party-stack/ontology/module";
import { makeSalesforceAdapter } from "@party-stack/salesforce-ontology/connect";
import { Effect } from "effect";
// The application supplies one approved account handle. Only the adapter
// knows which Salesforce operations implement a submission.
export default {
    exports: {
        crm: adapter({
            imports: { api: s.egressReference() },
            run: ({ env, egress, user }) =>
                Effect.gen(function* () {
                    return yield* makeSalesforceAdapter({
                        instanceUrl: "https://forms.example.my.salesforce.com",
                        apiVersion: "65.0",
                        context: { user },
                        egress: yield* egress.open(env.api),
                        select: {
                            objectTypeNames: ["Lead"],
                            actionTypeNames: ["createLead"],
                            functionNames: [],
                        },
                        crudActionTypes: [{ objectType: "Lead", operations: ["create"] }],
                        maxConcurrentRequests: 1,
                    });
                }),
        }),
    },
};
