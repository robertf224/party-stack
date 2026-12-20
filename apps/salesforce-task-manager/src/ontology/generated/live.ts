// Auto-generated file - do not edit manually

import {
    createOntologyReplica,
    type OntologyReplicaFactoryOptions,
    type OntologyReplica,
} from "@party-stack/ontology";
import ontology from "../ontology";
import type { SalesforceTaskManagerOntology, SalesforceTaskManagerOntologyContext } from "./types";

export async function createSalesforceTaskManagerOntologyReplica(
    opts: OntologyReplicaFactoryOptions<SalesforceTaskManagerOntologyContext>
): Promise<OntologyReplica<SalesforceTaskManagerOntology>> {
    return createOntologyReplica<SalesforceTaskManagerOntology, SalesforceTaskManagerOntologyContext>({
        ...opts,
        ir: ontology,
    });
}
