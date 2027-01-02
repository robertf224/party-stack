import type { LiveQuery } from "./OntologyReplica.js";

/** Subscribe for this test view's lifetime, including the initial delivery.
 * Reading before it arrives must never masquerade as an empty result. */
export async function observe<A>(query: LiveQuery<A>) {
    let stop!: () => void;
    await new Promise<void>((resolve, reject) => {
        stop = query.subscribe({ onData: () => resolve(), onError: reject });
    });
    return Object.assign(
        () => {
            const current = query.getSnapshot();
            if (current.status === "error") throw current.error;
            if (current.status !== "ready") throw new Error("Subscription closed.");
            return current.data;
        },
        { stop }
    );
}
