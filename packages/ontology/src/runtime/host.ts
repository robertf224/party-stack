import { makeReplica } from "@party-stack/ontology-replica";
import { Effect, Fiber } from "effect";
import { createOntologyReplicaAttachments } from "../live/attachments/createOntologyReplicaAttachments.js";
import { actionMutators } from "./transactions.js";
import type { OntologyReplica, OntologyReplicaWrites } from "../live/OntologyReplica.js";
import type { ConnectionMonitor } from "@party-stack/connect";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { ReplicaOptions, ReplicaService } from "@party-stack/ontology-replica";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Runtime } from "@party-stack/runtime";
import type { Scope } from "effect";
interface ReplicaHostCommonOptions {
    readonly id?: string;
    readonly live?: boolean;
    readonly ir: OntologyIR;
    readonly context: Record<string, unknown>;
    readonly hydrate?: string;
    readonly accessRevision?: string;
    readonly writes?: OntologyReplicaWrites;
    readonly authentication?: ConnectionMonitor;
    readonly cache?: ReplicaOptions["cache"];
    readonly demand?: ReplicaOptions["demand"];
    readonly maxOverfetchFactor?: number;
    readonly maxUnboundedRows?: number;
    readonly clientSessions?: ReplicaOptions["clientSessions"];
    readonly onDefinitionChange?: ReplicaOptions["onDefinitionChange"];
}
/** A native connection can additionally publish speculative parent state. */
export type ReplicaHostOptions = ReplicaHostCommonOptions & {
    readonly backend: OntologyBackendService;
};
export interface ReplicaHostService {
    readonly replica: ReplicaService;
    readonly backend: OntologyBackendService;
    readonly attachments: OntologyReplica["attachments"];
}

/** Application facade: adapt authoring types and SDK promises around the native scoped host. */
export const makeReplicaHost = Effect.fn("OntologyHost.open")(function* (
    options: ReplicaHostOptions
): Effect.fn.Return<ReplicaHostService, BackendError, Runtime | Scope.Scope> {
    const backend = options.backend;
    const replica = yield* makeReplica({
        id: options.id,
        live: options.live,
        definition: { kind: "static", ir: options.ir },
        context: options.context,
        hydrate: options.hydrate,
        accessRevision: options.accessRevision,
        backend,
        mutators: actionMutators(options.ir, options.writes?.mutators),
        outbox: options.writes?.outbox,
        authentication: options.authentication,
        cache: options.cache,
        demand: options.demand,
        readLimits: {
            maxOverfetchFactor: options.maxOverfetchFactor,
            maxUnboundedRows: options.maxUnboundedRows,
        },
        clientSessions: options.clientSessions,
        onDefinitionChange: options.onDefinitionChange,
    });
    const captured = yield* Effect.context<never>();
    const scope = yield* Effect.scope;
    const run = <A>(effect: Effect.Effect<A, BackendError>, signal?: AbortSignal) =>
        Effect.runPromiseWith(captured)(
            Effect.flatMap(Effect.forkIn(effect, scope), (fiber) =>
                Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(fiber)))
            ),
            { signal }
        );
    return {
        replica,
        backend,
        attachments: createOntologyReplicaAttachments({ attachments: replica.attachments, run, scope }),
    };
});
