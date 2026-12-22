// Auto-generated file - do not edit manually

import {
    createOntologyReplica,
    makeOntologyReplica,
    type ScopedOntologyReplicaOptions,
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

export function makeSalesforceTaskManagerOntologyReplica(
    opts: ScopedOntologyReplicaOptions<SalesforceTaskManagerOntologyContext>
): ReturnType<
    typeof makeOntologyReplica<SalesforceTaskManagerOntology, SalesforceTaskManagerOntologyContext>
> {
    return makeOntologyReplica<SalesforceTaskManagerOntology, SalesforceTaskManagerOntologyContext>({
        ...opts,
        ir: ontology,
    });
}
