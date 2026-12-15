import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { collectObjectAttachments } from "@party-stack/ontology-storage/blobs";
import { Clock, Effect, RcMap, Semaphore } from "effect";
import type { DemandPolicy } from "./demandCache.js";
import type { BackendAttachments } from "@party-stack/ontology-backend";
import type { QueryEntity } from "@party-stack/ontology-backend/query";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { TablesService } from "@party-stack/ontology-storage/tables";

// A pin owns the complete objects even when its projection selects no fields.
export function pinFiles(ir: OntologyIR, entities: readonly QueryEntity[]) {
    const files = new Map<string, attachment>();
    for (const entity of entities)
        for (const { attachment } of collectObjectAttachments(ir, entity.objectType, entity.value))
            if (!files.has(attachment.id)) files.set(attachment.id, attachment);
    return files;
}

type Work = Effect.Effect<void, BackendError>;

/** Share one limit across pin jobs. Check the cache under a per-file lock so a
 * peer's completed write is visible, or try again if that peer was cancelled. */
export const makePinFilePool = Effect.fnUntraced(function* (concurrency: number) {
    const permits = yield* Semaphore.make(concurrency);
    const locks = yield* RcMap.make({ lookup: () => Semaphore.make(1) });
    return {
        concurrency,
        run: (key: string, work: Work) =>
            Effect.scoped(
                Effect.flatMap(RcMap.get(locks, key), (lock) => lock.withPermit(permits.withPermit(work)))
            ),
        // Reserving pending roots during a cache write can see a busy blob.
        // Retry only that conflict, once all pin transfers have drained.
        reserve: (work: Work) =>
            Effect.catch(work, (error) =>
                error.kind === "Conflict" && error.retryable
                    ? permits.withPermits(concurrency)(work)
                    : Effect.fail(error)
            ),
    };
});
export type PinFilePool = Effect.Success<ReturnType<typeof makePinFilePool>>;

export function pinProgress(demand: DemandPolicy | undefined, id: string, generation: string) {
    if (!demand?.onPinProgress) return;
    return (value: Record<string, unknown>, files: number, installed: boolean) => {
        let results: number | undefined;
        try {
            results = demand.countPinResults?.(value);
        } catch {
            // A failed projection counter still allows file progress.
        }
        const publish = (downloaded: number) => {
            try {
                demand.onPinProgress?.(id, generation, { results, files, downloaded, installed });
            } catch {
                // An observer cannot veto an installation.
            }
        };
        publish(installed ? files : 0);
        return publish;
    };
}

const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pin", cause)));

export const downloadPinFiles = Effect.fnUntraced(function* (options: {
    readonly files: ReadonlyMap<string, attachment>;
    readonly pendingOwner: string;
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    readonly attachments?: Pick<BackendAttachments, "read">;
    readonly pool?: PinFilePool;
    readonly progress?: (downloaded: number) => void;
}) {
    const { files, pendingOwner, tables, blobs, attachments, pool, progress } = options;
    if (!blobs || !attachments)
        return yield* new BackendError({
            operation: "replica.pin",
            kind: "NotImplemented",
            retryable: false,
            message: "Offline attachment downloads require local byte storage and upstream attachment reads.",
        });
    const reserve = boundary(
        tables.transaction((tx) => blobs.in(tx).retain(pendingOwner, [...files.keys()], { bytes: true }))
    );
    yield* pool ? pool.reserve(reserve) : reserve;

    const load = Effect.fnUntraced(function* (file: attachment) {
        if ((yield* boundary(blobs.metadata(file.id)))?.byteKey) return;
        const bytes = yield* attachments.read(file);
        yield* boundary(blobs.cache(file.id, bytes));
    }, Effect.scoped);
    let downloaded = 0;
    let last = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
        files.values(),
        (file) =>
            Effect.gen(function* () {
                yield* pool ? pool.run(file.id, load(file)) : load(file);
                if (!progress) return;
                // Reserve the final count for the atomic installation, and coalesce
                // fast transfers without starving the observer on a slow connection.
                const count = ++downloaded;
                if (count === files.size) return;
                const now = yield* Clock.currentTimeMillis;
                if (count % 10 === 0 || now - last >= 1500) {
                    last = now;
                    progress(count);
                }
            }),
        { concurrency: pool?.concurrency ?? 1, discard: true }
    );
});
