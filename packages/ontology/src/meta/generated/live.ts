// Auto-generated file - do not edit manually

import ontology from "@party-stack/ontology-spec/meta";
import {
    createOntologyReplica,
    type OntologyReplicaFactoryOptions,
    type OntologyReplica,
} from "../../index.js";
import type { MetaOntology, MetaOntologyContext } from "@party-stack/ontology-spec/meta";

export async function createMetaOntologyReplica(
    opts: OntologyReplicaFactoryOptions<MetaOntologyContext>
): Promise<OntologyReplica<MetaOntology>> {
    return createOntologyReplica<MetaOntology, MetaOntologyContext>({
        ...opts,
        ir: ontology,
    });
}
