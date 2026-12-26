import { digestBytesSync } from "../blobs/bytes.js";
import { ontologyDefinitionSignature } from "../definition.js";
import { encodeValue } from "../storage/values.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const fingerprint = (input: unknown) => digestBytesSync(new TextEncoder().encode(encodeValue(input)));
/** Stable across wire encodings and named-field ordering. Includes provider identities. */
export const schemaRevision = (ontology: OntologyIR) => fingerprint(ontologyDefinitionSignature(ontology));
