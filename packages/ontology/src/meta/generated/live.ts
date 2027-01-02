// Auto-generated file - do not edit manually

import ontology from "@party-stack/ontology-spec/meta";
import {
    createOntologyReplica,
    makeOntologyReplica,
    type ScopedOntologyReplicaOptions,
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

export function makeMetaOntologyReplica(
    opts: ScopedOntologyReplicaOptions<MetaOntologyContext>
): ReturnType<typeof makeOntologyReplica<MetaOntology, MetaOntologyContext>> {
    return makeOntologyReplica<MetaOntology, MetaOntologyContext>({ ...opts, ir: ontology });
}
