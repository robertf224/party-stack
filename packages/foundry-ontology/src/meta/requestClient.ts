import type { OntologyClient } from "@party-stack/foundry-client";

/** Keep cancellation scoped to one SDK request or metadata load on the shared client. */
export function requestClient(client: OntologyClient, signal?: AbortSignal): OntologyClient {
    if (!signal) return client;
    signal.throwIfAborted();
    return {
        ...client,
        fetch: (input, init) =>
            client.fetch(input, {
                ...init,
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            }),
    };
}
