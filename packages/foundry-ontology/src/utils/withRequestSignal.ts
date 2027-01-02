import type { Client } from "@party-stack/foundry-client";

/** Keep the SDK client and its authenticated fetch. Either the caller's
 * scope or the SDK request can interrupt an in-flight read. */
export function withRequestSignal<C extends Client>(client: C, signal?: AbortSignal): C {
    if (!signal) return client;
    return {
        ...client,
        fetch(input: RequestInfo | URL, init?: RequestInit) {
            const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
            return client.fetch(input, {
                ...init,
                signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
            });
        },
    };
}
