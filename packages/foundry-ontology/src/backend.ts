import { createOntologyClient } from "@party-stack/foundry-client";
import { makeObjectSetWatcher, type WatcherOptions } from "@party-stack/foundry-client/object-set-watcher";
import { requestBudget, type OntologyBackendService } from "@party-stack/ontology-backend";
import { Effect, Stream } from "effect";
import { classifyFoundryFailure } from "./adapter/foundryErrors.js";
import {
    makeFoundryOntologyBackend,
    type FoundryOntologyBackendOptions,
} from "./adapter/makeFoundryOntologyBackend.js";
import { makeFoundryMetadataBackend as makeMetadataBackend } from "./meta/backend.js";
import { transport, type FoundryConnection } from "./transport.js";
import type { DefinitionSelection } from "@party-stack/ontology-backend/meta";
import type { OntologyIR } from "@party-stack/ontology-spec";

export type { FoundryOAuthConnectionOptions } from "./connectionOptions.js";
export { makeFoundryServiceConnector } from "./serviceConnector.js";

type Connection = FoundryConnection & { ontologyId: string };
interface Data {
    context: Record<string, unknown>;
    /** See `FoundryOntologyBackendOptions.maxOverfetchFactor`. Default 2. */
    maxOverfetchFactor?: number;
    /** See `FoundryOntologyBackendOptions.maxUnboundedRows`. Default 10,000. */
    maxUnboundedRows?: number;
    maxConcurrentRequests?: number;
}
interface Metadata {
    refetchInterval?: number | false;
    streamingFunctions?: readonly string[];
    /** Action type RIDs explicitly approved for publishing portable submission checks. */
    submissionCriteria?: readonly string[];
    maxConcurrentRequests?: number;
}

/** Use the selected Connect egress; credentials remain at its authority. */
export const makeFoundryConnectionClient = Effect.fnUntraced(function* (options: Connection) {
    return createOntologyClient({
        baseUrl: options.baseUrl,
        ontologyRid: options.ontologyId,
        ...(yield* transport(options)),
    });
});
// Joining a warm object set needs no new socket or frame. Both admission
// and messages already in a consumer's backlog can bypass the transport.
// Check the host grant at those boundaries as well.
const dataBackend = Effect.fnUntraced(function* (
    egress: Connection["egress"],
    options: FoundryOntologyBackendOptions
) {
    const backend = yield* makeFoundryOntologyBackend(options);
    const watch = backend.watch;
    if (!watch || !("webSocket" in egress)) return backend;
    const guarded: typeof watch = (document) => {
        const subscribe = watch(document);
        return (
            subscribe &&
            egress.check.pipe(
                Effect.andThen(subscribe),
                Effect.map((events) => events.pipe(Stream.tap(() => egress.check)))
            )
        );
    };
    return { ...backend, watch: guarded } satisfies OntologyBackendService;
});
export const makeFoundryBackend = Effect.fnUntraced(function* (
    options: Connection &
        Data & {
            ir: OntologyIR;
            watch?: boolean;
        }
) {
    return yield* dataBackend(options.egress, {
        ...options,
        requestBudget: requestBudget(options.maxConcurrentRequests),
        client: yield* makeFoundryConnectionClient(options),
    });
});
export const makeFoundryMetadataBackend = Effect.fnUntraced(function* (options: Connection & Metadata) {
    return makeMetadataBackend({
        client: yield* makeFoundryConnectionClient(options),
        refetchInterval: options.refetchInterval,
        streamingFunctions: options.streamingFunctions,
        submissionCriteria: options.submissionCriteria,
        requestBudget: requestBudget(options.maxConcurrentRequests),
    });
});

export interface FoundryAdapterOptions extends Connection, Data, Metadata {
    select?: DefinitionSelection;
    /** A connection opens lazily on the first watch. Disable for HTTP-only grants. */
    watch?: boolean | WatcherOptions;
}

/** One lifetime for one connection, ontology and authorization scope. A dynamic
 * replica recompiles its data backend when the metadata changes. Sibling views
 * and overlapping generations reuse the transport, request slots and watcher.
 * The final consumer closes the socket even if the adapter is retained. */
export const makeFoundryAdapter = Effect.fn("Foundry.adapter")(function* (options: FoundryAdapterOptions) {
    const client = yield* makeFoundryConnectionClient(options);
    const shared = requestBudget(options.maxConcurrentRequests);
    const watch =
        options.watch === false
            ? false
            : yield* makeObjectSetWatcher(
                  client,
                  typeof options.watch === "object" ? options.watch : undefined
              ).pipe(Effect.mapError((cause) => classifyFoundryFailure("foundry.watch", cause)));
    const meta = makeMetadataBackend({
        client,
        refetchInterval: options.refetchInterval,
        streamingFunctions: options.streamingFunctions,
        submissionCriteria: options.submissionCriteria,
        requestBudget: shared,
    });
    const { context, maxOverfetchFactor, maxUnboundedRows, select } = options;
    return {
        definition: { kind: "dynamic" as const, meta, select },
        context,
        backend: (ir: OntologyIR) =>
            dataBackend(options.egress, {
                client,
                context,
                ir,
                watch,
                maxOverfetchFactor,
                maxUnboundedRows,
                requestBudget: shared,
            }),
    };
});
