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
    /** The current counts first, when known, then each change: a first acquisition's file
     * transfers, and each installation whose counts differ. */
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
    /** `generation` was installed with this value and, for an attachments download, these
     * files and the keys of their stored copies. */
    readonly install: (
        generation: string,
        value: Readonly<Record<string, unknown>>,
        files: ReadonlyMap<string, attachment> | undefined,
        copies: ReadonlyMap<string, string>
    ) => void;
}

/** A download's graph evaluated from local data. */
export interface PinGraphValue {
    readonly generation: string;
    readonly value: Readonly<Record<string, unknown>>;
    /** For an attachments download. */
    readonly files?: ReadonlyMap<string, attachment>;
}

type Counts = Omit<PinProgress, "results">;
interface Registration {
    readonly observer: PinObserver;
    /** The observer's count, for the generation it was taken from. */
    results?: { readonly generation: string; readonly count: number | undefined };
    last?: PinProgress;
}
interface Installation {
    readonly generation: string;
    readonly files: ReadonlyMap<string, attachment>;
    readonly copies: ReadonlyMap<string, string>;
}
interface Entry {
    readonly registrations: Set<Registration>;
    /** The latest counts since the replica opened. */
    progress?: Counts;
    /** Identifies the acquisition pass whose transfers may still report. */
    pass?: object;
    /** The installation last reported, kept only while an observer wants installations. */
    reported?: Installation;
    /** Installations since the replica opened, so an evaluation can tell it is out of date. */
    installs: number;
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
 * counts. Only counts are kept; an installation's files are kept only while an observer wants
 * them, and are otherwise evaluated again from local data.
 */
export const makePinObservers = (options: {
    readonly blobs?: BlobStorageService;
    /** The graph of the generation given, or of the installed one, from local data. */
    readonly evaluate: (
        id: string,
        generation?: string
    ) => Effect.Effect<PinGraphValue | undefined, BackendError>;
    /** Counts saved with the download's record by an earlier run. */
    readonly saved: (id: string) => Effect.Effect<Counts | undefined, BackendError>;
    /** The counts changed: save them for observers elsewhere. */
    readonly changed: (id: string) => void;
}) => {
    const entries = new Map<string, Entry>();
    const entry = (id: string) => {
        let found = entries.get(id);
        if (!found) entries.set(id, (found = { registrations: new Set(), installs: 0 }));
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
    const announce = (registration: Registration, id: string, installation: Installation) => {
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
        install: (generation, value, files, copies) => {
            entry(id).pass = undefined;
            entry(id).installs++;
            update(
                id,
                { id, generation, files: files?.size ?? 0, downloaded: files?.size ?? 0, installed: true },
                value
            );
            const found = entry(id);
            const last = found.reported;
            if (
                !files ||
                (last?.generation === generation &&
                    last.files.size === files.size &&
                    [...files].every(
                        ([key, file]) =>
                            last.copies.get(key) === copies.get(key) && equalValues(last.files.get(key), file)
                    ))
            )
                return;
            const observers = installedBy(found);
            found.reported = observers.length ? { generation, files, copies } : undefined;
            for (const registration of observers) announce(registration, id, found.reported!);
        },
    });
    /** The current installation from local data, for an observer that missed its report. */
    const evaluateInstallation = Effect.fnUntraced(function* (id: string) {
        const graph = yield* options.evaluate(id);
        if (!graph?.files) return undefined;
        const copies = new Map<string, string>();
        if (options.blobs)
            for (const key of graph.files.keys()) {
                const stored = yield* options.blobs.metadata(key).pipe(Effect.orElseSucceed(() => undefined));
                if (stored?.byteKey) copies.set(key, stored.byteKey);
            }
        return { generation: graph.generation, files: graph.files, copies } satisfies Installation;
    });
    const observe = Effect.fnUntraced(function* (
        id: string,
        observer: PinObserver
    ): Effect.fn.Return<void, never, Scope.Scope> {
        // Evaluate before registering, so the first event already carries the observer's count.
        const ignore = <A>(work: Effect.Effect<A, BackendError>) =>
            work.pipe(
                Effect.catch((error) =>
                    Effect.as(
                        Effect.logDebug("Pin observer could not read the download's current state", error),
                        undefined
                    )
                )
            );
        const known =
            entries.get(id)?.progress ?? (observer.onProgress ? yield* ignore(options.saved(id)) : undefined);
        const registration: Registration = { observer };
        if (known && observer.onProgress && observer.countResults) {
            const graph = yield* ignore(options.evaluate(id, known.generation));
            if (graph)
                registration.results = { generation: graph.generation, count: count(observer, graph.value) };
        }
        // An installation committed while this evaluated makes the result out of date.
        let installation: Installation | undefined;
        for (let attempt = 0; observer.onInstalled && !entries.get(id)?.reported && attempt < 3; attempt++) {
            const installs = entries.get(id)?.installs ?? 0;
            installation = yield* ignore(evaluateInstallation(id));
            if ((entries.get(id)?.installs ?? 0) === installs) break;
            installation = undefined;
        }
        yield* Effect.acquireRelease(
            Effect.sync(() => {
                const found = entry(id);
                found.registrations.add(registration);
                // Anything reported while this evaluated is newer.
                const counts = found.progress ?? known;
                if (counts) deliver(registration, counts);
                if (!observer.onInstalled) return;
                found.reported ??= installation;
                if (found.reported) announce(registration, id, found.reported);
            }),
            () =>
                Effect.sync(() => {
                    const found = entries.get(id);
                    if (!found) return;
                    found.registrations.delete(registration);
                    if (!installedBy(found).length) found.reported = undefined;
                    if (!found.registrations.size && !found.progress) entries.delete(id);
                })
        );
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
            found.progress = found.pass = found.reported = undefined;
            if (!found.registrations.size) entries.delete(id);
        },
    };
};
export type PinObservers = ReturnType<typeof makePinObservers>;
