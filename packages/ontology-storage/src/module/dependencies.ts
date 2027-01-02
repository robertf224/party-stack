/** Stable, linear topological layers. Edges must name work in this plan.
 * The caller is responsible for establishing which dependencies exist and
 * whether independent work may run concurrently. */
export function dependencyLayers<K, A>(
    work: ReadonlyMap<K, A>,
    prerequisites: (item: A, key: K) => Iterable<K>,
    cycleMessage = "Circular dependency."
): K[][] {
    const remaining = new Map<K, number>();
    const dependents = new Map<K, K[]>();
    let ready: K[] = [];
    for (const [key, item] of work) {
        const needs = new Set(prerequisites(item, key));
        if (!needs.size) ready.push(key);
        else remaining.set(key, needs.size);
        for (const dependency of needs) {
            if (!work.has(dependency)) throw new TypeError("Unknown dependency.");
            const children = dependents.get(dependency);
            if (children) children.push(key);
            else dependents.set(dependency, [key]);
        }
    }
    const layers: K[][] = [];
    while (ready.length) {
        const current = ready;
        ready = [];
        layers.push(current);
        for (const key of current) {
            for (const child of dependents.get(key) ?? []) {
                const count = remaining.get(child)! - 1;
                if (count) remaining.set(child, count);
                else {
                    remaining.delete(child);
                    ready.push(child);
                }
            }
        }
    }
    if (remaining.size) throw new TypeError(cycleMessage);
    return layers;
}
