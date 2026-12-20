"use client";
import { createContext, useContext } from "react";
import type { OntologyReplica, OntologyDefinition } from "@party-stack/ontology";
export const OntologyContext = createContext<OntologyReplica | undefined>(undefined);
/** Optional access for commands such as actions, attachments and offline pins.
 * Query hooks also resolve the provider's view directly.
 */
export function useOntology<
    Definition extends OntologyDefinition = OntologyDefinition,
>(): OntologyReplica<Definition> {
    const ontology = useContext(OntologyContext);
    if (!ontology) throw new Error("useOntology requires an OntologyProvider.");
    return ontology as unknown as OntologyReplica<Definition>;
}
