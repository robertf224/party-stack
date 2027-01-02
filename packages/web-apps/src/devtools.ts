import type { OntologyRpcRequest } from "@party-stack/ontology-server/rpc";

export type Phase = "starting" | "connected" | "ready" | "closed" | "failed";
export interface Activity {
    readonly phase: Phase;
    /** Time from creating the frame until its first ready signal. */
    readonly readyMs?: number;
    readonly requests: number;
    readonly denied: number;
    /** Counts by RPC operation. Admission does not imply an action committed. */
    readonly operations: Readonly<Partial<Record<OntologyRpcRequest["operation"], number>>>;
}

export function inspect() {
    const start = performance.now();
    let snapshot: Activity = { phase: "starting", requests: 0, denied: 0, operations: {} };
    const listeners = new Set<() => void>();
    function publish(value: Activity) {
        snapshot = value;
        for (const listener of listeners) listener();
    }
    return {
        getSnapshot: () => snapshot,
        subscribe(this: void, listener: () => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        phase(phase: Phase) {
            if (snapshot.phase === "closed" || snapshot.phase === "failed" || snapshot.phase === phase)
                return;
            publish({
                ...snapshot,
                phase,
                ...(phase === "ready" && { readyMs: Math.round(performance.now() - start) }),
            });
        },
        admit(this: void, operation: OntologyRpcRequest["operation"], allowed: boolean) {
            if (snapshot.phase === "closed" || snapshot.phase === "failed") return;
            publish({
                ...snapshot,
                requests: snapshot.requests + 1,
                denied: snapshot.denied + (allowed ? 0 : 1),
                operations: {
                    ...snapshot.operations,
                    [operation]: (snapshot.operations[operation] ?? 0) + 1,
                },
            });
        },
    };
}
export type WebAppDevtools = Pick<ReturnType<typeof inspect>, "getSnapshot" | "subscribe">;
