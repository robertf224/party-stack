import { Effect, PubSub, Stream } from "effect";
import type { NetworkConnectivity, NetworkLinks } from "./types.js";

/** Platforms without a monitor still handle individual request failures normally. */
export const alwaysOnlineConnectivity: NetworkConnectivity = {
    online: Effect.succeed(true),
    changes: Stream.make(true),
};

/** Latest-value state with bounded delivery, owned by the platform scope. */
export const makeNetworkConnectivity = Effect.fnUntraced(function* (initial: boolean) {
    const events = yield* Effect.acquireRelease(
        PubSub.sliding<boolean>({ capacity: 1, replay: 1 }),
        PubSub.shutdown
    );
    let current = initial;
    yield* PubSub.publish(events, initial);
    return {
        online: Effect.sync(() => current),
        changes: Stream.fromPubSub(events),
        set: (value: boolean) =>
            Effect.sync(() => {
                if (value === current) return;
                current = value;
                PubSub.publishUnsafe(events, value);
            }),
    };
});

/** The link web and Expo runtimes report, and the one a source is reached over by default. */
export const INTERNET_LINK = "internet";

/**
 * Whether a source reached over `names` can be reached now: available while any of them is. A
 * source on the same device names no links and is always reachable. A link the platform does not
 * monitor is treated as available, so only a link known to be down holds a source back. Without
 * names, the source is reached over the internet.
 */
export function linkConnectivity(
    links: NetworkLinks,
    names: readonly string[] = [INTERNET_LINK]
): NetworkConnectivity {
    const unique = [...new Set(names)];
    const monitored = unique.flatMap((name) => (links[name] ? [links[name]] : []));
    // Same device, or reachable over a link nothing monitors: never held back.
    if (monitored.length === 0 || monitored.length < unique.length) return alwaysOnlineConnectivity;
    if (monitored.length === 1) return monitored[0]!;
    const online = Effect.map(
        Effect.forEach(monitored, (link) => link.online),
        (states) => states.some(Boolean)
    );
    return {
        online,
        changes: Stream.mergeAll(
            monitored.map((link) => link.changes),
            { concurrency: "unbounded" }
        ).pipe(
            Stream.mapEffect(() => online),
            Stream.changes
        ),
    };
}
