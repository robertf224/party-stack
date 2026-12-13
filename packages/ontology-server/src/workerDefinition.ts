import { Table } from "@party-stack/ontology-storage/tables";
import { Context, Effect } from "effect";
import type { OntologyIR } from "@party-stack/ontology-spec";

// Only the worker transport enables this extension. A header alone must never
// enable it for HTTP, socket or in-process calls.
export const WorkerTransport = Context.Reference<boolean>("@party-stack/ontology-server/WorkerTransport", {
    defaultValue: () => false,
});
export const workerDefinitionHeader = "x-party-stack-worker-definition";

const codec = Table.make<OntologyIR>({ name: "worker-definition" });
export function encodeWorkerDefinition(ir: OntologyIR) {
    try {
        return { workerDefinition: codec.encode(ir) };
    } catch {
        return {};
    }
}

// The ordinary definition hash check strictly decodes the IR before accepting it.
export const decodeWorkerDefinition = (encoded: string) =>
    Effect.try(() => codec.decode(encoded)).pipe(Effect.orElseSucceed(() => undefined));
