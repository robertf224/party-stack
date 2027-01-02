// Auto-generated file - do not edit manually

import {
    createOntologyReplica,
    makeOntologyReplica,
    type ScopedOntologyReplicaOptions,
    type OntologyReplicaFactoryOptions,
    type OntologyReplica,
} from "@party-stack/ontology";
import ontology from "../ontology";
import type { IssueTrackerOntology, IssueTrackerOntologyContext } from "./types";

export async function createIssueTrackerOntologyReplica(
    opts: OntologyReplicaFactoryOptions<IssueTrackerOntologyContext>
): Promise<OntologyReplica<IssueTrackerOntology>> {
    return createOntologyReplica<IssueTrackerOntology, IssueTrackerOntologyContext>({
        ...opts,
        ir: ontology,
    });
}

export function makeIssueTrackerOntologyReplica(
    opts: ScopedOntologyReplicaOptions<IssueTrackerOntologyContext>
): ReturnType<typeof makeOntologyReplica<IssueTrackerOntology, IssueTrackerOntologyContext>> {
    return makeOntologyReplica<IssueTrackerOntology, IssueTrackerOntologyContext>({ ...opts, ir: ontology });
}
