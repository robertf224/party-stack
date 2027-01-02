import {
    queryData,
    readObjects,
    BackendError,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import {
    boundedReader,
    executeQuery,
    referenceKeyHints,
    type QueryReader,
} from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { Effect } from "effect";
import { loadContent, type ContentCache, type Request } from "./attachments/content.js";
import { replicaUpstream, replicaContent, replicaController } from "./internal.js";
import type { ReplicaService } from "./service.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

export type ReplicaSources = Readonly<Record<string, ReplicaService>>;
const invalid = (message: string) =>
    new BackendError({ kind: "InvalidRequest", operation: "query", message, retryable: false });

/** Sources are local capabilities supplied with this read. Only independent
 * physical scans ever leave the process. Each uses its own authorized backend. */
export function querySources(
    replica: ReplicaService,
    backend: OntologyBackendService,
    sources: ReplicaSources | undefined,
    cache?: ContentCache
) {
    const readers = new Map<
        ReplicaService,
        { id: number; replica: ReplicaService; backend: OntologyBackendService; cache?: ContentCache }
    >();
    const bind = (service: ReplicaService) => {
        const current = readers.get(service);
        if (current) return current;
        const root = service === replica;
        const remote = root ? backend : service && replicaUpstream(service);
        if (!remote || (!root && !replicaController(service)))
            throw invalid("Pass an open replica as the query source.");
        const value = {
            id: readers.size,
            replica: service,
            backend: remote,
            cache: root ? cache : replicaContent(service),
        };
        readers.set(service, value);
        return value;
    };
    const primary = bind(replica);
    const named = Object.entries(sources ?? {}).map(([name, source]) => {
        if (!name.trim() || name.trim() !== name) throw invalid("Invalid query source name.");
        return [name, bind(source)] as const;
    });
    const definitions = named.length
        ? Object.fromEntries(named.map(([name, source]) => [name, source.replica.ir]))
        : undefined;
    const lookup = new Map(named);
    const resolve = (name?: string) => (name ? lookup.get(name)! : primary);
    const forRequest = (request: Request) => resolve(request.source);
    const hold = (request: Request) => forRequest(request).cache?.hold(request) ?? Effect.void;
    const load = (requests: Iterable<Request>, local: boolean) => {
        if (!named.length) return loadContent(requests, cache?.blobs, replica.attachments, local);
        const groups = new Map<typeof primary, Request[]>();
        for (const request of requests) {
            const owner = forRequest(request);
            const batch = groups.get(owner) ?? [];
            batch.push(request);
            groups.set(owner, batch);
        }
        return Effect.forEach(
            groups,
            ([owner, group]) => loadContent(group, owner.cache?.blobs, owner.replica.attachments, local),
            { concurrency: "unbounded", discard: true }
        );
    };
    const list = [...readers.values()];
    const execution = (plans: readonly QueryReader[]) => ({
        reader: plans[0]!,
        sources: named.length
            ? Object.fromEntries(named.map(([name, source]) => [name, plans[source.id]!]))
            : undefined,
        context: replica.context,
    });
    const read = (document: QueryDocument, inputs?: Record<string, unknown>) => {
        if (!named.length) return queryData(backend, document, { inputs });
        return executeQuery(document, {
            ...execution(
                list.map(({ replica, backend }) =>
                    boundedReader(
                        {
                            ir: replica.ir,
                            metadata: backend.attachments?.metadata,
                            ...referenceKeyHints(replica.query),
                            loadSubset: (objectType, query) =>
                                Effect.map(
                                    readObjects(backend, objectSubset(objectType, query)),
                                    (snapshot) => snapshot.rows
                                ),
                        },
                        backend.readLimits
                    )
                )
            ),
            inputs,
            inputDefinitions: document.inputs,
        }).pipe(Effect.map(({ value }) => value));
    };
    return { primary, resolve, list, named: !!named.length, definitions, execution, hold, load, read };
}
export type QuerySources = ReturnType<typeof querySources>;
