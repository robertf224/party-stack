import { Effect, PubSub, Stream } from "effect";
import type { NetworkConnectivity, NetworkLink, NetworkLinks } from "./types.js";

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

/** The network web and Expo runtimes report their connection as reaching, and the one a source
 * is on by default. */
export const INTERNET = "internet";

/** A platform that monitors no links. */
export const noNetworkLinks: NetworkLinks = { current: Effect.succeed([]), changes: Stream.make([]) };

/** Latest-value links, owned by the platform scope. */
export const makeNetworkLinks = Effect.fnUntraced(function* (initial: readonly NetworkLink[]) {
    const events = yield* Effect.acquireRelease(
        PubSub.sliding<readonly NetworkLink[]>({ capacity: 1, replay: 1 }),
        PubSub.shutdown
    );
    let current = initial;
    yield* PubSub.publish(events, initial);
    return {
        current: Effect.sync(() => current),
        changes: Stream.fromPubSub(events),
        set: (links: readonly NetworkLink[]) =>
            Effect.sync(() => {
                current = links;
                PubSub.publishUnsafe(events, links);
            }),
    };
});

/** One link whose availability a platform monitor reports. */
export const singleNetworkLink = (
    connectivity: NetworkConnectivity,
    describe: () => Omit<NetworkLink, "available">
): NetworkLinks => ({
    current: Effect.map(connectivity.online, (available) => [{ ...describe(), available }]),
    changes: Stream.map(connectivity.changes, (available) => [{ ...describe(), available }]),
});

/**
 * Whether a source on `networks` can be reached now: while a link reaching one of them is
 * available. A source on the same device is on no network and is always reachable. A network no
 * link reaches is treated as available (nothing monitors it), so only links known to be down hold
 * a source back. Without `networks`, the source is on the internet.
 */
export function networkConnectivity(
    links: NetworkLinks,
    networks: readonly string[] = [INTERNET]
): NetworkConnectivity {
    if (networks.length === 0) return alwaysOnlineConnectivity;
    const reachable = (current: readonly NetworkLink[]) =>
        networks.some((network) => {
            const reaching = current.filter((link) => link.networks.includes(network));
            return reaching.length === 0 || reaching.some((link) => link.available);
        });
    return {
        online: Effect.map(links.current, reachable),
        changes: links.changes.pipe(Stream.map(reachable), Stream.changes),
    };
}
