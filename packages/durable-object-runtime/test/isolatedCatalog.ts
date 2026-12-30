import { schema as s } from "@party-stack/ontology-spec";
import { createOntology, lookup, deleteObject } from "@party-stack/ontology-spec/program";
import {
    deploymentReference,
    installedOntology,
    egress,
    implementation,
    provide,
} from "@party-stack/ontology/module";

// The app ships before the adapter. Only its requirements are fixed here.
const directory = installedOntology("directory", {
    imports: { api: s.egressReference({ methods: ["GET"], pathPrefix: "/data" }), version: s.string() },
});
const key = { id: s.string(), api: s.egressReference("network") };
const app = s.ontology({
    id: "catalog",
    user: s.string(),
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: key }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference("directory") },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({ parameters: key, program: (p) => [createObject("Account", p)] }),
        revoke: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        attach: s.actionType({
            parameters: {
                account: objectReference("Account"),
                version: s.string(),
                deployment: deploymentReference(),
            },
            program: ({ account, version, deployment }) => [
                createObject("Source", {
                    id: version,
                    data: createOntology(directory, { api: lookup(account).api, version, deployment }),
                }),
            ],
        }),
    }),
});
export default provide(implementation(app), { directory, network: egress("https://remote.example") });
