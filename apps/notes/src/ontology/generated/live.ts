// Auto-generated file - do not edit manually

import {
    createOntologyReplica,
    type OntologyReplicaFactoryOptions,
    type OntologyReplica,
} from "@party-stack/ontology";
import ontology from "../ontology";
import type { NotesOntology, NotesOntologyContext } from "./types";

export async function createNotesOntologyReplica(
    opts: OntologyReplicaFactoryOptions<NotesOntologyContext>
): Promise<OntologyReplica<NotesOntology>> {
    return createOntologyReplica<NotesOntology, NotesOntologyContext>({
        ...opts,
        ir: ontology,
    });
}
