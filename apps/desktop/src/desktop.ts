import { definePin, type EffectOntologyReplica, type OntologyReplica } from "@party-stack/ontology";
import { reconcilePin, type PinWrite, type ReplicaPins } from "@party-stack/ontology-replica";
import { subscribeToQuery, type SubscriptionControl } from "@party-stack/ontology-subscriptions";
import { Runtime } from "@party-stack/runtime";
import { Effect, Exit, Fiber, Schedule, Scope, Semaphore, Stream } from "effect";
import { appId, grants, type AppId, type Intent, type Manifest } from "./artifact";
import { group, makeConnections, partition, type Connect, type Profile } from "./connections";
import { loadPackage } from "./install";
import { observations } from "./journal";
import { downloads, installations, releaseById, type Installation, type Workspace } from "./model";
import { appDemand, audioPin, catalogDemand, releasePin, retain } from "./retain";
import type { HostedReplica } from "@party-stack/ontology-host";

export interface RunningApp {
    manifest: Manifest;
    data: OntologyReplica<Workspace>;
}
const notes = definePin("daybreak/guide/notes", { query: observations });
interface WebApp {
    open?: HostedReplica["view"];
    manifest: Manifest;
    html: string;
    data?: never;
}
export interface Slot {
    installation: Installation;
    current?: RunningApp | WebApp;
    error?: string;
}
export interface Snapshot {
    apps: Partial<Record<AppId, Slot>>;
    audio: ReadonlyMap<string, "saving" | "saved" | "failed">;
    error?: string;
}
export const initial: Snapshot = { apps: {}, audio: new Map() };
export function handler(snapshot: Snapshot, intent: Intent) {
    for (const { current } of Object.values(snapshot.apps))
        if (current?.data && current.manifest.open.includes(intent.type)) return current;
    return undefined;
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : "Installation failed.");

interface Session {
    scope: Scope.Closeable;
    replica: EffectOntologyReplica<Workspace>;
}

// One author for local choices, one coalesced reconciliation pass. No work
// depends on a component being mounted or on a particular event being delivered.
export const makeDesktop = Effect.fn("Desktop.open")(function* (
    profile: Profile,
    connect: Connect,
    hydrate?: string
) {
    const { local, store, workspace, runtime, backend, guests } = yield* makeConnections(
        profile,
        connect,
        hydrate
    );
    const owner = yield* Effect.scope;
    const gate = yield* Semaphore.make(1);
    const choices = { installations, downloads };
    const wake: SubscriptionControl["invalidate"] = Effect.suspend(() => updates.invalidate);
    const sessions = new Map<string, Session>();
    const packages = new Map<string, { manifest: Manifest; digest: string; group: string }>();
    const listeners = new Set<() => void>();
    let snapshot = initial;
    const publish = (next: Snapshot) => {
        snapshot = next;
        for (const notify of listeners) notify();
    };
    const watch = (pins: ReplicaPins, scope: Scope.Scope) =>
        Stream.runForEach(pins.changes, () =>
            wake.pipe(Effect.tapError(report), Effect.retry({ schedule: Schedule.spaced(1000) }))
        ).pipe(Effect.forkIn(scope));
    const session = Effect.fn("Desktop.session")(function* (key: string) {
        const current = sessions.get(key);
        if (current) return current.replica;
        const scope = yield* Scope.fork(owner);
        const replica = yield* workspace(key).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void))
        );
        yield* watch(replica.replica.demand.pins, scope);
        sessions.set(key, { scope, replica });
        return replica;
    });
    let notebook: { scope: Scope.Closeable; host: HostedReplica } | undefined;
    const acquireJournal = Effect.gen(function* () {
        if (notebook) return notebook.host;
        const scope = yield* Scope.fork(owner);
        const host = yield* guests.get("journal").pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void))
        );
        yield* watch(host.replica.demand.pins, scope);
        notebook = { scope, host };
        return host;
    });
    const read = Effect.fn("Desktop.readPackage")(function* (app: AppId, id: string, group: string) {
        const [release] = yield* store.query(releaseById, { readFrom: "local", inputs: { id } });
        if (!release || release.app !== app) return yield* Effect.fail(new Error("Package unavailable."));
        const cached = packages.get(id);
        if (
            cached &&
            cached.group === group &&
            cached.digest === release.sha256 &&
            cached.manifest.version === release.version
        )
            return cached.manifest;
        const artifact = yield* Effect.tryPromise({
            try: async (signal) => loadPackage(store.view, release, { signal, group, local: true }),
            catch: (cause) => new Error("Cannot open " + id + ". " + message(cause)),
        });
        packages.set(id, { manifest: artifact, digest: release.sha256, group });
        return artifact;
    });

    // Materialize the shell's view and select only transitions whose packages
    // and data have been verified on this device. No release can nominate itself.
    const reconcile = Effect.fn("Desktop.reconcile")(function* (
        state: import("@party-stack/ontology-spec/query").QueryResult<typeof choices>
    ) {
        const ready: Installation[] = [];
        yield* retain(store.replica.demand.pins, catalogDemand);
        const releases = yield* reconcilePin(
            store.replica,
            releasePin,
            { device: local.replica },
            { readiness: "perRoot" }
        );
        const apps: Snapshot["apps"] = {};
        const audio = new Map<string, "saving" | "saved" | "failed">();
        const keep = new Set<string>();
        let keepJournal = false;
        const groups = Map.groupBy(state.installations, (row) => partition(profile, row));
        for (const [key, rows] of groups) {
            const standalone = rows.every((row) => grants[appId(row.id)].main === "web");
            const team = standalone ? undefined : yield* session(key);
            let book: HostedReplica | undefined;
            const launch = (manifest: Manifest): RunningApp | WebApp => {
                if (manifest.main.kind === "web")
                    return {
                        manifest,
                        html: manifest.main.html,
                        open: manifest.main.contract ? book?.view : undefined,
                    };
                if (!team) throw new Error("Missing workspace.");
                return { manifest, data: team.view };
            };
            const demand: PinWrite[] = [];
            const candidates = new Map<AppId, Manifest>();
            for (const row of rows) {
                if (!row.desired) continue;
                const id = appId(row.id);
                const slot: Slot = { installation: row };
                apps[id] = slot;
                // Both revisions own their data until the new version is usable.
                for (const revision of new Set([row.active, row.desired])) {
                    if (!revision) continue;
                    keep.add(revision);
                    const status = releases.keys.get(revision);
                    if (status === "failed") slot.error = releases.errors.get(revision)?.message;
                    if (status === "missing") slot.error = "Package unavailable.";
                    if (status !== "ready" && revision !== row.active) continue;
                    const result = yield* Effect.result(read(id, revision, row.group));
                    if (result._tag === "Failure") {
                        slot.error = message(result.failure);
                        continue;
                    }
                    const manifest = result.success;
                    if (manifest.main.kind === "web" && manifest.main.contract) {
                        keepJournal = true;
                        const get = yield* Effect.result(acquireJournal);
                        if (get._tag === "Failure") {
                            slot.error = message(get.failure);
                            continue;
                        }
                        book = get.success;
                        const pin = (yield* retain(book.replica.demand.pins, [notes])).status(notes);
                        if (pin?.error) slot.error = pin.error.message;
                        if (!pin?.ready && revision !== row.active) continue;
                    }
                    demand.push(...appDemand(manifest));
                    if (revision === row.active) slot.current = launch(manifest);
                    else candidates.set(id, manifest);
                }
            }
            const { status: pinned } = team
                ? yield* retain(team.replica.demand.pins, demand)
                : { status: () => undefined };
            if (team && rows.some((row) => row.id === "music")) {
                if (rows.some((row) => row.id === "music" && row.desired)) {
                    const selection = yield* reconcilePin(team.replica, audioPin, { device: local.replica });
                    for (const [key, status] of selection.keys)
                        audio.set(
                            String(key),
                            status === "ready" ? "saved" : status === "pending" ? "saving" : "failed"
                        );
                } else if ((yield* team.replica.demand.pins.list).some((pin) => pin.name === audioPin.name)) {
                    yield* team.replica.demand.pins.clear(audioPin.name);
                }
            }
            for (const row of rows) {
                const id = appId(row.id);
                if (!row.desired) {
                    ready.push(row);
                    continue;
                }
                const next = candidates.get(id);
                if (!next) continue;
                const progress = appDemand(next).map(pinned);
                const failed = progress.find((s) => s?.error);
                if (failed?.error) apps[id]!.error = failed.error.message;
                if (!progress.every((p) => p?.ready)) continue;
                ready.push(row);
            }
        }
        if (!keepJournal && notebook && !(yield* notebook.host.replica.outbox.entries).length) {
            yield* retain(notebook.host.replica.demand.pins, []);
            yield* Scope.close(notebook.scope, Exit.void);
            notebook = undefined;
        }
        for (const id of packages.keys()) if (!keep.has(id)) packages.delete(id);
        for (const [key, entry] of sessions) {
            if (groups.has(key)) continue;
            if ((yield* entry.replica.outbox.entries).length) continue;
            yield* Scope.close(entry.scope, Exit.void);
            sessions.delete(key);
        }
        publish({ apps, audio });
        return ready;
    });

    // A static guide has no journal binding. A queued or blocked entry
    // still needs the installed interactive app to sync or resolve it.
    const checkJournal = Effect.fn("Desktop.checkJournal")(function* (id: AppId, next?: string) {
        if (id !== "guide" || !notebook) return;
        if (next && next === snapshot.apps.guide?.installation.active) return;
        const target = next && packages.get(next)?.manifest.main;
        if (target && target.kind === "web" && target.contract) return;
        if ((yield* notebook.host.replica.outbox.entries).length)
            return yield* Effect.fail(new Error("Sync pending edits before replacing or removing this app."));
    });
    const revision = (row: Installation) => JSON.stringify([row.active, row.desired, row.group]);
    const report = (error: unknown) => Effect.sync(() => publish({ ...snapshot, error: message(error) }));
    const updates = yield* subscribeToQuery(backend, {
        name: "desktop.installations",
        includeExisting: true,
        query: choices,
        rows: (read) => gate.withPermit(Effect.flatMap(read, reconcile)).pipe(Effect.tapError(report)),
        key: (row) => row.id,
        revision,
        run: (row, { id: idempotencyKey }) =>
            gate
                .withPermit(
                    Effect.gen(function* () {
                        // User intent may have changed while the runner recorded the occurrence.
                        const state = yield* local.query(choices);
                        const current = state.installations.find((item) => item.id === row.id);
                        if (!current || revision(current) !== revision(row)) return;
                        const id = appId(row.id);
                        yield* checkJournal(id, row.desired);
                        if (row.desired) {
                            yield* local.actions.activate({ id, active: row.desired }, { idempotencyKey });
                            return;
                        }
                        // A removal is resumable. Never delete the group's cached rows or outbox.
                        for (const item of state.downloads.filter((item) => item.app === id)) {
                            yield* local.actions.remove(
                                { id: item.id },
                                { idempotencyKey: JSON.stringify([idempotencyKey, item.id]) }
                            );
                        }
                        yield* local.actions.uninstall({ id }, { idempotencyKey });
                    })
                )
                .pipe(Effect.tapError(report)),
    }).pipe(Effect.provideService(Runtime, runtime));
    yield* watch(store.replica.demand.pins, owner);
    yield* runtime.scheduler.start;

    const run = <A, E>(work: Effect.Effect<A, E>) =>
        Effect.runPromise(Effect.flatMap(Effect.forkIn(gate.withPermit(work), owner), Fiber.join));
    const uninstall = Effect.fn("Desktop.uninstall")(function* (id: AppId) {
        const rows = yield* local.query(installations);
        const app = rows.find((row) => row.id === id);
        if (!app?.desired) return;
        const key = partition(profile, app);
        yield* checkJournal(id);
        // Another app in this group can still sync the same outbox after a restart.
        // Never retire the last route back to pending or blocked changes.
        if (
            grants[id].main !== "web" &&
            !rows.some((row) => row.id !== id && row.desired && partition(profile, row) === key)
        ) {
            const client = yield* session(key);
            if ((yield* client.outbox.entries).length)
                return yield* Effect.fail(new Error("Sync pending edits before removing this app."));
        }
        yield* local.actions.request({ id, desired: "" });
    });
    return {
        getSnapshot: () => snapshot,
        subscribe: (notify: () => void) => {
            listeners.add(notify);
            return () => {
                listeners.delete(notify);
            };
        },
        catalog: store.view,
        install: (id: AppId, desired: string, shared = false) => {
            if (!desired) return Promise.reject(new Error("Choose an app release."));
            const target = { id, desired, group: shared ? group : "" };
            partition(profile, target);
            return run(local.actions.install(target));
        },
        request: (id: AppId, desired: string) =>
            desired
                ? run(Effect.andThen(checkJournal(id, desired), local.actions.request({ id, desired })))
                : Promise.reject(new Error("Choose an app release.")),
        uninstall: (id: AppId) => run(uninstall(id)),
        download: (id: string) => run(local.actions.download({ id, app: "music", track: id })),
        remove: (id: string) => run(local.actions.remove({ id })),
        retry: () => {
            void run(wake).catch((error) => publish({ ...snapshot, error: message(error) }));
        },
    };
});
export type Desktop = Effect.Success<ReturnType<typeof makeDesktop>>;
