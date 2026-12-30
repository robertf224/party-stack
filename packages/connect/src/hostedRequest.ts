import { BackendError } from "@party-stack/ontology-backend";
import { egressMethods } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";

export interface HostedEgress {
    /** Pin SDK URLs to this origin before handing the relative path to the grant. */
    readonly origin: string;
    readonly client: Pick<OpenedEgress, "fetch" | "webSocket">;
}
const forbidden = () =>
    new BackendError({
        operation: "egress",
        kind: "Forbidden",
        retryable: false,
        message: "The request is outside the approved origin or method set.",
    });
export function relativePath(origin: string, url: URL, socket = false) {
    const expected = socket ? "wss:" : "https:";
    if (
        url.protocol !== expected ||
        "https://" + url.host !== origin ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname.startsWith("//")
    )
        return Effect.fail(forbidden());
    return Effect.succeed(url.pathname + url.search);
}

/** Normalize before the network boundary. The grant still enforces its own
 * path, methods, allowed headers, cancellation, and credential policy. */
export const hostedRequest = Effect.fnUntraced(function* (
    { origin, client }: { readonly origin: string; readonly client: Pick<OpenedEgress, "fetch"> },
    url: URL,
    verb: string,
    headers: Headers,
    signal: AbortSignal,
    body?: BodyInit | null
) {
    const path = yield* relativePath(origin, url);
    const method = egressMethods.find((m) => m === verb);
    if (!method) return yield* forbidden();
    // The transport sets its own framing. Never propagate ambient trace context.
    for (const name of ["b3", "traceparent", "tracestate", "baggage", "content-length"]) headers.delete(name);
    return yield* client.fetch(path, { method, headers, body, signal });
});
