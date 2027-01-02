import { digestBytesSync } from "@party-stack/ontology-storage/blobs";
import { Table } from "@party-stack/ontology-storage/tables";

const codec = Table.make<unknown>({ name: "program.identity" });
const bytes = new TextEncoder();
export const fingerprint = (value: unknown) => digestBytesSync(bytes.encode(codec.encode(value)));
