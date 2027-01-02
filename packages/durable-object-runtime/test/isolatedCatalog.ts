import { egressAuthority } from "@party-stack/ontology-spec";
import { schema as s } from "@party-stack/ontology-spec";
import { deriveEgress, instantiate, lookup, deleteObject } from "@party-stack/ontology-spec/program";
import { moduleReference, moduleSignature, implementOntology, provide } from "@party-stack/ontology/module";

// The app ships before the adapter. Only its requirements are fixed here.
const directory = moduleSignature({
    exports: { directory: s.ontologyReference() },
    imports: { api: s.egressReference(), version: s.string() },
});
const key = { id: s.string(), api: s.egressReference("network") };
const app = s.ontology({
    id: "catalog",
    user: s.string(),
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: key }),
        Source: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), data: s.ontologyReference() },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        enroll: s.actionType({
            parameters: { id: key.id },
            program: ({ id }) => [createObject("Account", { id, api: deriveEgress("network") })],
        }),
        revoke: s.actionType({
            parameters: { account: objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        attach: s.actionType({
            parameters: {
                account: objectReference("Account"),
                version: s.string(),
                deployment: moduleReference(directory),
            },
            program: ({ account, version, deployment }) => [
                createObject("Source", {
                    id: version,
                    data: instantiate(deployment, { api: lookup(account).api, version }).directory,
                }),
            ],
        }),
    }),
});
export default provide(implementOntology(app), {
    directory,
    network: egressAuthority("https://remote.example/data"),
});
