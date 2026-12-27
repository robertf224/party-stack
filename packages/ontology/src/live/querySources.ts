import type { LiveQueryOptions } from "./OntologyReplica.js";
import type { ReplicaService } from "@party-stack/ontology-replica";

// A view's object identity includes its actual authority and lifetime. Two
// callers with the same schema and sourceId can have different visibility.
const identities = new WeakMap<ReplicaService, number>();
let next = 0;
function identity(replica: ReplicaService) {
    const held = identities.get(replica);
    if (held !== undefined) return held;
    const value = next++;
    identities.set(replica, value);
    return value;
}
export function bindQuerySources(options: LiveQueryOptions = {}) {
    const { sources, ...settings } = options;
    const entries = sources && Object.entries(sources).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (!entries?.length) return { options: settings };
    return {
        key: entries.map(([name, { replica }]) => [name, identity(replica)]),
        definitions: Object.fromEntries(entries.map(([name, { replica }]) => [name, replica.ir])),
        options: {
            ...settings,
            sources: Object.fromEntries(entries.map(([name, { replica }]) => [name, replica])),
        },
    };
}
