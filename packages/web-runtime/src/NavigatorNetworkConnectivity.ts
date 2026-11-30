import { INTERNET, makeNetworkConnectivity, singleNetworkLink } from "@party-stack/runtime";
import { Effect, PubSub, Stream } from "effect";
import type { NetworkLink, NetworkLinks } from "@party-stack/runtime";

const WORKER_CONNECTIVITY_SAMPLE_MS = 1_000;

/** Native listeners and the worker event fallback belong to the caller's platform scope. */
export const makeNavigatorNetworkConnectivity = Effect.fnUntraced(function* () {
    const state = yield* makeNetworkConnectivity(navigator.onLine !== false);
    const target = typeof window === "undefined" ? globalThis : window;
    const events = yield* Effect.acquireRelease(
        PubSub.sliding<void>({ capacity: 1, replay: 1 }),
        PubSub.shutdown
    );
    let observed = navigator.onLine !== false;
    const changed = () => {
        observed = navigator.onLine !== false;
        PubSub.publishUnsafe(events, undefined);
    };
    const sample = () => {
        if (observed !== (navigator.onLine !== false)) changed();
    };
    yield* Effect.acquireRelease(
        Effect.sync(() => {
            target.addEventListener("online", changed);
            target.addEventListener("offline", changed);
        }),
        () =>
            Effect.sync(() => {
                target.removeEventListener("online", changed);
                target.removeEventListener("offline", changed);
            })
    );
    const changes = Stream.fromPubSub(events).pipe(
        Stream.mapEffect(() => state.set(navigator.onLine !== false))
    );
    yield* Stream.runDrain(changes).pipe(Effect.forkScoped({ startImmediately: true }));
    // SharedWorkers can observe onLine changes without receiving native events
    // (including Chromium's emulated offline mode). Sample only the local flag.
    if (typeof window === "undefined")
        yield* Effect.forever(
            Effect.sleep(WORKER_CONNECTIVITY_SAMPLE_MS).pipe(Effect.andThen(Effect.sync(sample)))
        ).pipe(Effect.forkScoped);
    return {
        online: Effect.suspend(() => {
            sample();
            // Record an observed state before returning it. Otherwise a
            // quick reconnect can overtake the event consumer: it sees true -> true,
            // and an outbox that just paused never receives its reconnect wakeup.
            const online = navigator.onLine !== false;
            return state.set(online).pipe(Effect.as(online));
        }),
        changes: state.changes,
    };
});

/** The Network Information API, where the browser has it (Chromium). */
interface NavigatorConnection {
    readonly type?: string;
    readonly saveData?: boolean;
}
const linkKinds = new Set<NetworkLink["kind"]>(["wifi", "cellular", "ethernet", "bluetooth", "other"]);

/** The browser's connection as one link to the internet: available as `navigator.onLine`
 * reports, of the kind and with the data-saving preference the browser exposes, if any. */
export const makeNavigatorNetworkLinks = Effect.fnUntraced(function* (): Effect.fn.Return<
    NetworkLinks,
    never,
    import("effect").Scope.Scope
> {
    const connectivity = yield* makeNavigatorNetworkConnectivity();
    return singleNetworkLink(connectivity, () => {
        const connection = (navigator as { readonly connection?: NavigatorConnection }).connection;
        const kind = connection?.type as NetworkLink["kind"] | undefined;
        return {
            kind: kind && linkKinds.has(kind) ? kind : "unknown",
            networks: [INTERNET],
            ...(connection?.saveData !== undefined && { prefersReducedData: connection.saveData }),
        };
    });
});
