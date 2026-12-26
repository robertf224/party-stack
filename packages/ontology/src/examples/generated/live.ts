// Auto-generated file - do not edit manually

import {
    createOntologyReplica,
    makeOntologyReplica,
    type ScopedOntologyReplicaOptions,
    type OntologyReplicaFactoryOptions,
    type OntologyReplica,
} from "../../index.js";
import ontology from "../blog.js";
import type { BlogOntology, BlogOntologyContext } from "./types.js";

export async function createBlogOntologyReplica(
    opts: OntologyReplicaFactoryOptions<BlogOntologyContext>
): Promise<OntologyReplica<BlogOntology>> {
    return createOntologyReplica<BlogOntology, BlogOntologyContext>({
        ...opts,
        ir: ontology,
    });
}

export function makeBlogOntologyReplica(
    opts: ScopedOntologyReplicaOptions<BlogOntologyContext>
): ReturnType<typeof makeOntologyReplica<BlogOntology, BlogOntologyContext>> {
    return makeOntologyReplica<BlogOntology, BlogOntologyContext>({ ...opts, ir: ontology });
}
