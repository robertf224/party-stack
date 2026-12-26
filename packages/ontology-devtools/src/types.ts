import type { OntologyReplica, OntologyDefinition } from "@party-stack/ontology";
import type { TanStackDevtoolsReactPlugin } from "@tanstack/react-devtools";

export interface OntologyDevtoolsPanelProps<
    Ontology extends OntologyDefinition = OntologyDefinition,
    MetaOntology extends OntologyDefinition = OntologyDefinition,
> {
    ontology: OntologyReplica<Ontology>;
    metaOntology?: OntologyReplica<MetaOntology>;
    theme?: "light" | "dark";
}

export interface OntologyDevtoolsPluginOptions<
    Ontology extends OntologyDefinition = OntologyDefinition,
    MetaOntology extends OntologyDefinition = OntologyDefinition,
> {
    ontology: OntologyReplica<Ontology>;
    id?: string;
    metaOntology?: OntologyReplica<MetaOntology>;
    name?: TanStackDevtoolsReactPlugin["name"];
    defaultOpen?: boolean;
}

/** Inspectors never invoke application-specific actions or functions. */
export type InspectedReplica = Pick<
    OntologyReplica,
    "ir" | "replica" | "traces" | "diagnostics" | "system" | "pins" | "attachments" | "liveQuery" | "outbox"
>;
