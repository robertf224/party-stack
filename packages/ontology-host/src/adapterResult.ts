import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { immutableDefinition, validate, type OntologyIR } from "@party-stack/ontology-spec";
import { OntologyIRSchema } from "@party-stack/ontology-spec/effect";
import { Effect, Schema } from "effect";
import type { ReplicaOptions } from "@party-stack/ontology-replica";

/** Dynamic adapters use the same definition and backend factory as a replica.
 * Discovery fixes a schema for this activation. A guest's schema is untrusted. */
export type Discoverable = Pick<ReplicaOptions, "definition" | "backend">;
export type AdapterResult = OntologyBackendService | Discoverable;

const invalid = () =>
    new BackendError({
        kind: "InvalidResponse",
        operation: "adapter.open",
        message: "Invalid adapter definition.",
        retryable: false,
    });
const decode = Schema.decodeUnknownSync(OntologyIRSchema, { onExcessProperty: "error" });
export const checkedDefinition = (value: unknown, id: string) =>
    Effect.try({
        try: () => {
            const result: OntologyIR = { ...decode(value), id };
            if (validate(result).kind === "err") throw invalid();
            return immutableDefinition(result);
        },
        catch: invalid,
    });
export const discover = Effect.fnUntraced(function* (source: AdapterResult, id: string) {
    if (!("definition" in source)) return yield* invalid();
    const { definition } = source;
    const value =
        definition.kind === "dynamic" ? yield* pull(definition.meta, definition.select) : definition.ir;
    return yield* checkedDefinition(value, id);
});
export const backendFor = (source: AdapterResult, ir: OntologyIR) =>
    !("definition" in source)
        ? Effect.succeed(source)
        : typeof source.backend === "function"
          ? source.backend(ir)
          : Effect.succeed(source.backend);
