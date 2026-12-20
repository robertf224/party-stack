// Auto-generated file - do not edit manually

import { createOntologyReplica, type OntologyReplica } from "../../index.js";
import ontology from "../blog.js";
import type { OntologyReplicaFactoryOptions } from "../../index.js";
import type { BlogOntology } from "./types.js";

export async function createBlogOntologyReplica<
    Context extends Record<string, unknown> = Record<string, unknown>,
>(opts: OntologyReplicaFactoryOptions<Context>): Promise<OntologyReplica<BlogOntology>> {
    return createOntologyReplica<BlogOntology, Context>({
        ...opts,
        ir: ontology,
    });
}
