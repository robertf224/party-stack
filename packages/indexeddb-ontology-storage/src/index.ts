import { OntologyStorage, makeOntologyStorage, type StorageModel } from "@party-stack/ontology-storage";
import { Effect, Layer } from "effect";
import * as Tables from "./tables.js";

export const make = (model: StorageModel, options: Tables.Options) =>
    Effect.map(Tables.make(options), (tables) => makeOntologyStorage(model, tables));
/** Supply the IndexedDb platform layer for this driver. */
export const layer = (model: StorageModel, options: Tables.Options) =>
    Layer.effect(OntologyStorage, make(model, options));
