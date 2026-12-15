import type { OrderedPage, OrderedPageOptions } from "../../tanstack/orderedPage.js";
import type { OntologyObject } from "@party-stack/ontology-spec";
import type { Collection } from "@tanstack/db";

export type OntologyCollection<T extends OntologyObject> = Collection<T, string | number>;

export type LiveOntologyCollection<T extends OntologyObject> = OntologyCollection<T> & {
    /**
     * Prepare a live ascending page with the primary key breaking ties. Returns undefined
     * if the source cannot serve an exact bounded window. Only subscribing acquires demand.
     */
    readonly watchPage: (options: OrderedPageOptions<T>) => OrderedPage<T> | undefined;
};
