import { OntologyStorage, makeOntologyStorage, type StorageModel } from "@party-stack/ontology-storage";
import { Effect, Layer } from "effect";
import * as Tables from "./tables.js";

export const make = (model: StorageModel, options?: Parameters<typeof Tables.make>[0]) =>
    Effect.map(Tables.make(options), (tables) => makeOntologyStorage(model, tables));
export const layer = (model: StorageModel, options?: Parameters<typeof Tables.make>[0]) =>
    Layer.effect(OntologyStorage, make(model, options));
