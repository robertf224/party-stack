import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { BackendError } from "@party-stack/ontology-backend";
import { makeRuntimeBackend, type RuntimeBackendOptions } from "@party-stack/ontology-backend/owned";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { claimDurableObjectOntology } from "../index.js";
import { makeR2Bytes } from "../r2.js";
import { makeDurableObjectRuntime } from "../runtime.js";
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2/ReadWriteBucket";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";

export interface AlchemyOntologyOptions {
    readonly ir: OntologyIR;
    readonly bucket: ReadWriteBucketClient;
    readonly ontologyId: string;
    /** SQLite quota for this deployment; omitted quotas remain unknown. */
    readonly storageLimitBytes?: number;
    /** Authority-owned key service; can use Workers secrets or an external key-management service. */
    readonly encryptionKeyring?: EncryptionKeyringService;
    /** Hourly by default once the host starts the runtime scheduler. */
    readonly gc?: RuntimeBackendOptions["maintenance"];
    readonly context?: Record<string, unknown>;
    readonly mutators?: RuntimeBackendOptions["mutators"];
    readonly functions?: RuntimeBackendOptions["functions"];
}
const failure = (cause: unknown) =>
    cause instanceof BackendError
        ? cause
        : new BackendError({
              operation: "alchemy-ontology",
              kind: "Unavailable",
              message: "Durable Object ontology storage failed.",
              retryable: false,
              cause,
          });
const boundary = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.mapError(failure));
/** Acquire in Alchemy's inner DO constructor. Application rows and blob metadata share Tables. */
export const makeAlchemyOntology = Effect.fn("AlchemyOntology.make")(function* (
    options: AlchemyOntologyOptions
) {
    const state = yield* DurableObjectState;
    const bytes = yield* makeR2Bytes({
        bucket: options.bucket,
        installationId: state.id.toString(),
        ontologyId: options.ontologyId,
    });
    const { runtime, alarm } = yield* boundary(
        makeDurableObjectRuntime({
            storage: state.raw.storage,
            owner: state.id.toString(),
            namespace: options.ontologyId,
            storageLimitBytes: options.storageLimitBytes,
            encryptionKeyring: options.encryptionKeyring,
            bytes,
        })
    );
    yield* boundary(claimDurableObjectOntology(runtime.tables, options.ontologyId));
    const backend = yield* makeRuntimeBackend({
        ir: options.ir,
        context: options.context,
        mutators: options.mutators,
        functions: options.functions,
        ownerLiveness: exclusiveOwnerLiveness(state.raw.storage),
        maintenance:
            options.gc === false
                ? false
                : { ...options.gc, intervalMs: options.gc?.intervalMs ?? 60 * 60_000 },
    }).pipe(Effect.provideService(Runtime, runtime));
    return {
        backend,
        blobs: backend.blobs,
        capacity: runtime.capacity,
        collectGarbage: backend.collectGarbage(),
        runtime,
        alarm,
    };
});
