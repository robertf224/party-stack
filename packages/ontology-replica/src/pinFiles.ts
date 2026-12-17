import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { withObjectSources } from "@party-stack/ontology-storage";
import { collectObjectAttachments } from "@party-stack/ontology-storage/blobs";
import { Clock, Effect } from "effect";
import type { BlobManagerService } from "./attachments/manager.js";
import type { ReplicaService } from "./engine.js";
import type { QueryEntity } from "@party-stack/ontology-backend/query";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { TablesService } from "@party-stack/ontology-storage/tables";

// A pin owns the complete objects even when its projection selects no fields. Handles carry
// their source, as public reads give them, whether the rows were read in a transaction or not.
export function pinFiles(ir: OntologyIR, entities: readonly QueryEntity[]) {
    const types = new Map(ir.objectTypes.map((type) => [type.name, type]));
    const files = new Map<string, attachment>();
    for (const entity of entities) {
        const objectType = types.get(entity.objectType);
        const object = objectType
            ? withObjectSources({ ir, objectType, object: entity.value, key: entity.key })
            : entity.value;
        for (const { attachment } of collectObjectAttachments(ir, entity.objectType, object))
            if (!files.has(attachment.id)) files.set(attachment.id, attachment);
    }
    return files;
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
    /** The replica's background load slots, shared with its subset fetches. */
    readonly slots: ReplicaService["backgroundLoads"];
    /** Each file stored. `notify` coalesces fast transfers without starving observers of a
     * slow connection. */
    readonly progress?: (downloaded: number, notify: boolean) => void;
}) {
    const { files, owner, pendingOwner, tables, blobs, manager, slots, progress } = options;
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
    let scheduled = false;
    let pending = false;
    const download = Effect.fnUntraced(function* (file: attachment, wait: boolean) {
        const copy = yield* manager.download(file.id, {
            meta: { attachment: file },
            slot: slots.withPermit,
            wait,
        });
        if (copy === undefined) return false;
        copies.set(file.id, copy);
        // Reserve the final count for the atomic installation.
        const count = copies.size;
        if (!progress || count === files.size) return true;
        const now = yield* Clock.currentTimeMillis;
        const notify = count % 10 === 0 || now - last >= 1500;
        if (notify) last = now;
        progress(count, notify);
        // A quick burst can be followed by a stalled transfer. Flush its latest count even if
        // nothing else completes. The pass scope cancels the timer on completion or cancellation.
        pending = !notify;
        if (pending && !scheduled) {
            scheduled = true;
            yield* Effect.forkScoped(
                Effect.sleep(1500).pipe(
                    Effect.map(() => {
                        scheduled = false;
                        if (pending && copies.size < files.size) progress(copies.size, true);
                    })
                )
            );
        }
        return true;
    });
    // Another reader may hold a file for as long as its consumer takes, so fetch the rest first.
    // The slots bound the transfers; this only bounds how many wait for one.
    const busy: attachment[] = [];
    yield* Effect.forEach(
        files.values(),
        (file) =>
            Effect.map(download(file, false), (done) => {
                if (!done) busy.push(file);
            }),
        { concurrency: slots.concurrency, discard: true }
    );
    yield* Effect.forEach(busy, (file) => download(file, true), {
        concurrency: slots.concurrency,
        discard: true,
    });
    return copies;
}, Effect.scoped);
