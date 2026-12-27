import { definePin } from "@party-stack/ontology";
import { pinRecordKey, type ReplicaPins, type PinWrite, type PinRecord } from "@party-stack/ontology-replica";
import { Effect } from "effect";
import { type Manifest } from "./artifact";
import { documents, issues, tracks, savedAudio, type Installation, installedPin, libraryPin } from "./model";

// The controller owns just these families. Two apps in a shared group can
// retain the same query independently. Replica GC accounts for both owners.
const prefix = "daybreak/";
const content = definePin("audio", { query: savedAudio });
const sets = {
    documents: definePin("documents", { query: documents }),
    issues: definePin("issues", { query: issues }),
    tracks: definePin("tracks", { query: tracks }),
};

export const packagePin = (id: string) => ({ ...installedPin, name: prefix + "releases", inputs: { id } });
export function catalogDemand(installed: readonly Installation[]): PinWrite[] {
    return [
        { ...libraryPin, name: prefix + "apps" },
        ...installed.flatMap((row) =>
            row.desired ? [row.desired, row.active].filter(Boolean).map(packagePin) : []
        ),
    ];
}

const collection = prefix + "music/audio";
export const audioPin = (tracks: readonly string[]) => ({
    ...content,
    name: collection,
    inputs: { ids: [...new Set(tracks)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) },
});
function savedSelection(pin: Pick<PinRecord, "inputs">) {
    const ids = pin.inputs.ids;
    return Array.isArray(ids) && ids.every((item): item is string => typeof item === "string") ? ids : [];
}
export function appDemand(manifest: Manifest) {
    return manifest.pins.map((key) => ({ ...sets[key], name: prefix + manifest.app + "/" + key }));
}

export function planPins(previous: readonly PinRecord[], desired: readonly PinWrite[]) {
    const current = new Map(previous.filter((p) => p.name.startsWith(prefix)).map((p) => [p.id, p]));
    const unique = new Map(desired.map((p) => [pinRecordKey(p), p]));
    const set = Array.from(unique)
        .filter(([key]) => !current.has(key))
        .map(([, value]) => value);
    const next = desired.find((pin) => pin.name === collection);
    const pending = next && !current.get(pinRecordKey(next))?.ready;
    const selected = new Set(next ? savedSelection({ inputs: next.inputs ?? {} }) : []);
    const saved = new Set<string>();
    const remove: string[] = [];
    // Keep the last complete selection until a replacement is ready. This
    // also works after a crash between requesting a larger list and saving it.
    for (const [key, record] of current) {
        const ids = record.ready && record.name === collection ? savedSelection(record) : [];
        const keep = ids.filter((id) => selected.has(id));
        if (!unique.has(key) && !(pending && keep.length)) remove.push(key);
        for (const id of keep) saved.add(id);
    }
    return { set, remove, current, saved };
}

export const retain = Effect.fn("Desktop.retain")(function* (
    pins: ReplicaPins,
    desired: readonly PinWrite[]
) {
    const { set, remove, current, saved } = planPins(yield* pins.list, desired);
    if (set.length || remove.length) yield* pins.update({ set, remove });
    return { status: (pin: PinWrite) => current.get(pinRecordKey(pin)), saved };
});
