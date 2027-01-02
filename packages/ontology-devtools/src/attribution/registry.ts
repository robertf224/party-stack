export interface DemandOwner {
    readonly id: string;
    readonly name: string;
    readonly source: string;
}
export interface QueryConsumer {
    readonly owner: DemandOwner;
    readonly kind: "query" | "fragment";
    readonly value: object;
}
const consumers = new Set<QueryConsumer>();
const listeners = new Set<() => void>();
let revision = 0;
const changed = () => {
    revision++;
    for (const listener of listeners) listener();
};
export function registerQueryConsumer(
    owner: DemandOwner,
    value: object,
    kind: QueryConsumer["kind"] = "query"
) {
    const consumer = { owner, value, kind };
    consumers.add(consumer);
    changed();
    return () => {
        if (consumers.delete(consumer)) changed();
    };
}
export const queryConsumers = () => [...consumers];
export const attributionRevision = () => revision;
export function subscribeAttribution(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
