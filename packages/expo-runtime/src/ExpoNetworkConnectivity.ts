import { INTERNET, makeNetworkLinks, RuntimeError } from "@party-stack/runtime";
import NetInfo from "@react-native-community/netinfo";
import { Effect } from "effect";
import type { NetworkLink, NetworkLinks } from "@party-stack/runtime";
import type { NetInfoState } from "@react-native-community/netinfo";

const kinds: Readonly<Record<string, NetworkLink["kind"]>> = {
    wifi: "wifi",
    cellular: "cellular",
    ethernet: "ethernet",
    bluetooth: "bluetooth",
    wimax: "cellular",
    vpn: "other",
    other: "other",
};

/** NetInfo reports the connection in use: one link to the internet, with its kind and whether
 * it is metered. NetInfo does not report Low Data Mode or Data Saver. */
const linkOf = (state: NetInfoState): NetworkLink => {
    const details = state.details as { readonly isConnectionExpensive?: boolean } | null;
    return {
        kind: kinds[state.type] ?? "unknown",
        available: state.isConnected === true,
        networks: [INTERNET],
        ...(typeof details?.isConnectionExpensive === "boolean" && {
            metered: details.isConnectionExpensive,
        }),
    };
};

export const makeExpoNetworkLinks = Effect.fnUntraced(function* (): Effect.fn.Return<
    NetworkLinks,
    RuntimeError,
    import("effect").Scope.Scope
> {
    const initial = yield* Effect.tryPromise({
        try: () => NetInfo.fetch(),
        catch: (cause) => new RuntimeError({ operation: "expoRuntime.connectivity", cause }),
    });
    const links = yield* makeNetworkLinks([linkOf(initial)]);
    yield* Effect.acquireRelease(
        Effect.sync(() =>
            NetInfo.addEventListener((value) => {
                Effect.runSync(links.set([linkOf(value)]));
            })
        ),
        (unsubscribe) => Effect.sync(unsubscribe)
    );
    return { current: links.current, changes: links.changes };
});
