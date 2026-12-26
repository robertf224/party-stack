import {
    queryConsumers,
    subscribeAttribution,
    type QueryConsumer,
} from "../../../packages/ontology-devtools/lib/attribution/registry.js";

/** Committed component inputs, not all locally cached entities. Never open a
 * second subscription while measuring a visit or record note contents. */
function ids(consumer: QueryConsumer) {
    const { value, kind } = consumer;
    const data = kind === "query" && "data" in value ? value.data : value;
    const rows: unknown[] = Array.isArray(data) ? data : [data];
    return rows.flatMap((row) =>
        row && typeof row === "object" && "id" in row && typeof row.id === "string" ? [row.id] : []
    );
}
const lists = () => queryConsumers().filter((c) => c.kind === "query" && c.owner.name === "NoteList");
export const visibleNoteIds = () => new Set(lists().flatMap(ids));

/** Register only newly committed lists. Ignore cleanup and unrelated updates. */
export function onListCommit(listener: (ids: string[], completeness: unknown) => void) {
    const seen = new WeakSet(lists().map((c) => c.value));
    return subscribeAttribution(() => {
        for (const consumer of lists()) {
            if (seen.has(consumer.value)) continue;
            seen.add(consumer.value);
            listener(
                ids(consumer),
                "completeness" in consumer.value ? consumer.value.completeness : undefined
            );
        }
    });
}
type Visit = { start: number; commits: { at: number; count: number; completeness: unknown }[] };
export function recordListCommits(current: () => Visit | undefined) {
    return onListCommit((rows, completeness) => {
        const visit = current();
        if (visit)
            visit.commits.push({ at: performance.now() - visit.start, count: rows.length, completeness });
    });
}

const changes: { key: string; type: "enter" | "leave" }[] = [];
let observing = false;
export function recordTabChanges() {
    if (observing) return;
    observing = true;
    let previous = visibleNoteIds();
    onListCommit((rows) => {
        const next = new Set(rows);
        for (const key of next) if (!previous.has(key)) changes.push({ key, type: "enter" });
        for (const key of previous) if (!next.has(key)) changes.push({ key, type: "leave" });
        if (changes.length > 500) changes.splice(0, changes.length - 500);
        previous = next;
    });
}

export function inspectTab(keys: readonly string[]) {
    return {
        consumers: queryConsumers()
            .filter(({ owner }) => ["NoteList", "NoteMenu", "NotePreview"].includes(owner.name))
            .map((c) => ({
                owner: c.owner.name,
                id: c.owner.id,
                kind: c.kind,
                rows: ids(c).filter((id) => keys.includes(id)),
            })),
        changes: changes.filter((c) => keys.includes(c.key)),
    };
}
