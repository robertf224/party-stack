import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import type { BackendError } from "@party-stack/ontology-backend";
import type { attachment } from "@party-stack/ontology-spec/values";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";
import type { Scope } from "effect";

/** One download's counts for one generation. They are advisory: a retry restarts them and a
 * refresh can change the totals. `PinRecord.ready` says whether the data is available offline. */
export interface PinProgress {
    readonly id: string;
    readonly generation: string;
    /** Distinct files the download's graph requires. */
    readonly files: number;
    /** Files stored locally, including cache hits. */
    readonly downloaded: number;
    /** The generation was installed in a committed transaction. */
    readonly installed: boolean;
    /** The observer's `countResults`, where it can run. */
    readonly results?: number;
}

/** The files one committed generation of a download retains. */
export interface PinInstallation {
    readonly id: string;
    readonly generation: string;
    /** Attachment handles by ID. */
    readonly files: ReadonlyMap<string, attachment>;
    /** Find a retained file on this device. Undefined for files outside this installation,
     * and where the byte store has no local files. It never downloads, and does not extend
     * retention, so the file can be gone by the time it is used. */
    readonly localUri: (attachmentId: string) => Effect.Effect<string | undefined, unknown>;
}

/** Callbacks for one download. They run synchronously, and an exception thrown by one is
 * ignored: it cannot undo an installation. Queue expensive work separately. */
export interface PinObserver {
    /** Count the results in the download's projected value, for `onProgress`. A nested
     * projection can count differently from the objects the download retains. It runs where
     * the graph is evaluated, on the replica that owns the download. */
    readonly countResults?: (value: Readonly<Record<string, unknown>>) => number | undefined;
    /** The current counts first, when known, then coalesced file counts during acquisition and
     * each installation whose counts differ. */
    readonly onProgress?: (progress: PinProgress) => void;
    /** The files of an `attachments: "all"` download, on the replica that owns it: its current
     * installation first, when there is one, then each new generation, each refresh that adds,
     * removes or replaces a file, and each reopening of the replica. */
    readonly onInstalled?: (installation: PinInstallation) => void;
}

/** What one download reports while it acquires and installs. */
export interface PinEvents {
    /** A first acquisition of `generation` evaluated its graph: counts start over. The returned
     * function reports each further file stored, and notifies observers when `notify` is set. */
    readonly start: (
        generation: string,
        value: Readonly<Record<string, unknown>>,
        files: number
    ) => (downloaded: number, notify: boolean) => void;
    /** `generation` was installed with this value and, for an attachments download, these files. */
    readonly install: (
        generation: string,
        value: Readonly<Record<string, unknown>>,
        installation: InstalledFiles | undefined
    ) => void;
}

type Counts = Omit<PinProgress, "results">;
interface Registration {
    readonly observer: PinObserver;
    /** Hold callbacks until the initial count and installation have been read. */
    pending: boolean;
    /** The observer's count, for the generation it was taken from. */
    results?: { readonly generation: string; readonly count: number | undefined };
    last?: PinProgress;
}
/** Saved with the pin's byte roots. The visible rows can already refer to different files. */
export interface InstalledFiles {
    readonly generation: string;
    readonly files: ReadonlyMap<string, attachment>;
    readonly copies: ReadonlyMap<string, string>;
}
export const sameInstallation = (last: InstalledFiles | undefined, next: InstalledFiles) =>
    last?.generation === next.generation &&
    last.files.size === next.files.size &&
    [...next.files].every(
        ([key, file]) =>
            last.copies.get(key) === next.copies.get(key) && equalValues(last.files.get(key), file)
    );
interface Entry {
    readonly registrations: Set<Registration>;
    /** The latest counts since the replica opened. */
    progress?: Counts;
    /** Identifies the acquisition pass whose transfers may still report. */
    pass?: object;
    /** The installation last reported, kept only while an observer wants installations. */
    reported?: InstalledFiles;
    /** Invalidate pending reads when the download is removed. */
    removals: number;
}

const count = (observer: PinObserver, value: Readonly<Record<string, unknown>>) => {
    try {
        return observer.countResults?.(value);
    } catch {
        // A failed counter still allows file progress.
        return undefined;
    }
};

/**
 * The owning replica's observers of its downloads, by pin ID. Downloads report here whether or
 * not anything observes them, so an observer that arrives later starts from the current
 * counts. A download's committed files stay in memory only while an observer wants them.
 */
export const makePinObservers = (options: {
    readonly blobs?: BlobStorageService;
    /** The graph for an observer's result counter, from local data. */
    readonly evaluate: (
        id: string,
        generation: string
    ) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, BackendError>;
    readonly installation: (id: string) => Effect.Effect<InstalledFiles | undefined, BackendError>;
    /** Counts saved with the download's record by an earlier run. */
    readonly saved: (id: string) => Effect.Effect<Counts | undefined, BackendError>;
    /** The counts changed: save them for observers elsewhere. */
    readonly changed: (id: string) => void;
}) => {
    const entries = new Map<string, Entry>();
    const entry = (id: string) => {
        let found = entries.get(id);
        if (!found) entries.set(id, (found = { registrations: new Set(), removals: 0 }));
        return found;
    };
    const deliver = (
        registration: Registration,
        counts: Counts,
        value?: Readonly<Record<string, unknown>>
    ) => {
        const { observer } = registration;
        if (!observer.onProgress) return;
        if (value && observer.countResults)
            registration.results = { generation: counts.generation, count: count(observer, value) };
        if (registration.pending) return;
        const results =
            registration.results?.generation === counts.generation ? registration.results.count : undefined;
        const event: PinProgress = results === undefined ? counts : { ...counts, results };
        if (equalValues(event, registration.last)) return;
        registration.last = event;
        try {
            observer.onProgress(event);
        } catch {
            // An observer cannot veto progress.
        }
    };
    const announce = (registration: Registration, id: string, installation: InstalledFiles) => {
        const { files, generation } = installation;
        try {
            registration.observer.onInstalled?.({
                id,
                generation,
                files,
                localUri: (key) =>
                    options.blobs?.localUri && files.has(key)
                        ? options.blobs.localUri(key)
                        : Effect.succeed(undefined),
            });
        } catch {
            // An observer cannot veto a committed installation.
        }
    };
    const update = (id: string, counts: Counts, value?: Readonly<Record<string, unknown>>, notify = true) => {
        const found = entry(id);
        found.progress = counts;
        if (notify) for (const registration of found.registrations) deliver(registration, counts, value);
        options.changed(id);
    };
    const installedBy = (found: Entry) =>
        [...found.registrations].filter((registration) => registration.observer.onInstalled);
    const events = (id: string): PinEvents => ({
        start: (generation, value, files) => {
            const pass = {};
            entry(id).pass = pass;
            update(id, { id, generation, files, downloaded: 0, installed: false }, value);
            // Observers that arrive later, and the saved counts, see every file.
            return (downloaded, notify) => {
                const found = entries.get(id);
                if (found?.pass === pass)
                    update(id, { id, generation, files, downloaded, installed: false }, undefined, notify);
            };
        },
        install: (generation, value, installation) => {
            entry(id).pass = undefined;
            const files = installation?.files.size ?? 0;
            update(id, { id, generation, files, downloaded: files, installed: true }, value);
            const found = entry(id);
            if (!installation || sameInstallation(found.reported, installation)) return;
            const observers = installedBy(found);
            found.reported = observers.length ? installation : undefined;
            for (const registration of observers)
                if (!registration.pending) announce(registration, id, installation);
        },
    });
    const observe = Effect.fnUntraced(function* (
        id: string,
        observer: PinObserver
    ): Effect.fn.Return<void, never, Scope.Scope> {
        // Register before reading so a concurrent install takes precedence over the saved files.
        const ignore = <A>(work: Effect.Effect<A, BackendError>) =>
            work.pipe(
                Effect.catch((error) =>
                    Effect.as(
                        Effect.logDebug("Pin observer could not read the download's current state", error),
                        undefined
                    )
                )
            );
        const registration: Registration = { observer, pending: true };
        const found = yield* Effect.acquireRelease(
            Effect.sync(() => {
                const found = entry(id);
                found.registrations.add(registration);
                return found;
            }),
            (found) =>
                Effect.sync(() => {
                    found.registrations.delete(registration);
                    if (!installedBy(found).length) found.reported = undefined;
                    if (!found.registrations.size && !found.progress) entries.delete(id);
                })
        );
        const removals = found.removals;
        const known = found.progress ?? (observer.onProgress ? yield* ignore(options.saved(id)) : undefined);
        if (known && observer.onProgress && observer.countResults) {
            const value = yield* ignore(options.evaluate(id, known.generation));
            if (value && !registration.results)
                registration.results = { generation: known.generation, count: count(observer, value) };
        }
        const saved =
            observer.onInstalled && !found.reported ? yield* ignore(options.installation(id)) : undefined;
        registration.pending = false;
        const counts = found.progress ?? (found.removals === removals ? known : undefined);
        if (counts) deliver(registration, counts);
        if (!observer.onInstalled) return;
        if (found.removals === removals) found.reported ??= saved;
        if (found.reported) announce(registration, id, found.reported);
    });
    return {
        events,
        observe,
        /** The latest counts since the replica opened. */
        progress: (id: string) => entries.get(id)?.progress,
        /** A removed download keeps its observers, in case it is requested again. */
        forget: (id: string) => {
            const found = entries.get(id);
            if (!found) return;
            found.removals++;
            found.progress = found.pass = found.reported = undefined;
            if (!found.registrations.size) entries.delete(id);
        },
    };
};
export type PinObservers = ReturnType<typeof makePinObservers>;
