import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { collectObjectAttachments } from "@party-stack/ontology-storage/blobs";
import { Clock, Effect } from "effect";
import type { BlobManagerService } from "./attachments/manager.js";
import type { PinPolicy, PinProgress } from "./demandCache.js";
import type { QueryEntity } from "@party-stack/ontology-backend/query";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { TablesService } from "@party-stack/ontology-storage/tables";
import type { Semaphore } from "effect";

// A pin owns the complete objects even when its projection selects no fields.
export function pinFiles(ir: OntologyIR, entities: readonly QueryEntity[]) {
    const files = new Map<string, attachment>();
    for (const entity of entities)
        for (const { attachment } of collectObjectAttachments(ir, entity.objectType, entity.value))
            if (!files.has(attachment.id)) files.set(attachment.id, attachment);
    return files;
}

/** Report one pin's progress. An installation with the counts already reported is not news. */
export function pinProgress(policy: PinPolicy | undefined, id: string) {
    if (!policy?.onProgress) return;
    let installation: PinProgress | undefined;
    return (generation: string, value: Record<string, unknown>, files: number, installed: boolean) => {
        let results: number | undefined;
        try {
            results = policy.countResults?.(value);
        } catch {
            // A failed counter still allows file progress.
        }
        const publish = (downloaded: number) => {
            const event = { id, generation, results, files, downloaded, installed };
            if (equalValues(event, installation)) return;
            installation = installed ? event : undefined;
            try {
                policy.onProgress?.(event);
            } catch {
                // An observer cannot veto an installation.
            }
        };
        publish(installed ? files : 0);
        return publish;
    };
}

/** Report one pin's committed files unless the last report already described these handles
 * and stored copies. Starts empty, so a reopened replica reports again. */
export function pinInstallations(policy: PinPolicy | undefined, id: string, blobs?: BlobStorageService) {
    if (!policy?.onInstalled) return;
    let reported:
        | {
              readonly generation: string;
              readonly files: ReadonlyMap<string, attachment>;
              readonly copies: ReadonlyMap<string, string>;
          }
        | undefined;
    return (
        generation: string,
        files: ReadonlyMap<string, attachment>,
        copies: ReadonlyMap<string, string>
    ) => {
        const last = reported;
        if (
            last?.generation === generation &&
            last.files.size === files.size &&
            [...files].every(
                ([key, file]) =>
                    last.copies.get(key) === copies.get(key) && equalValues(last.files.get(key), file)
            )
        )
            return;
        reported = { generation, files, copies };
        try {
            policy.onInstalled?.({
                id,
                generation,
                files,
                localUri: (key) =>
                    blobs?.localUri && files.has(key) ? blobs.localUri(key) : Effect.succeed(undefined),
            });
        } catch {
            // An observer cannot veto a committed installation.
        }
    };
}

const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(Effect.mapError((cause) => classifyBackendFailure("replica.pin", cause)));

/** Make every file available locally and return the key of each stored copy. The pending
 * owner keeps new files until the installation retains them. */
export const downloadPinFiles = Effect.fnUntraced(function* (options: {
    readonly files: ReadonlyMap<string, attachment>;
    readonly owner: string;
    readonly pendingOwner: string;
    readonly tables: TablesService;
    readonly blobs?: BlobStorageService;
    readonly manager?: Pick<BlobManagerService, "download">;
    readonly concurrency?: number;
    readonly slots?: Semaphore.Semaphore;
    readonly progress?: (downloaded: number) => void;
}) {
    const { files, owner, pendingOwner, tables, blobs, manager, concurrency = 1, slots, progress } = options;
    if (!blobs || !manager)
        return yield* new BackendError({
            operation: "replica.pin",
            kind: "NotImplemented",
            retryable: false,
            message: "Offline attachment downloads require local byte storage.",
        });
    // Files the installed graph already retains need no second root, so refreshing an
    // unchanged pin writes none.
    yield* boundary(
        tables.transaction((tx) =>
            blobs.in(tx).retain(pendingOwner, [...files.keys()], { bytes: true, unlessRetainedBy: owner })
        )
    );
    const copies = new Map<string, string>();
    let last = yield* Clock.currentTimeMillis;
    const download = Effect.fnUntraced(function* (file: attachment, wait: boolean) {
        const copy = yield* manager.download(file.id, { meta: { attachment: file }, slots, wait });
        if (copy === undefined) return false;
        copies.set(file.id, copy);
        // Reserve the final count for the atomic installation, and coalesce
        // fast transfers without starving the observer on a slow connection.
        const count = copies.size;
        if (!progress || count === files.size) return true;
        const now = yield* Clock.currentTimeMillis;
        if (count % 10 === 0 || now - last >= 1500) {
            last = now;
            progress(count);
        }
        return true;
    });
    // Another reader may hold a file for as long as its consumer takes, so fetch the rest first.
    const busy: attachment[] = [];
    yield* Effect.forEach(
        files.values(),
        (file) =>
            Effect.map(download(file, false), (done) => {
                if (!done) busy.push(file);
            }),
        { concurrency, discard: true }
    );
    yield* Effect.forEach(busy, (file) => download(file, true), { concurrency, discard: true });
    return copies;
});
