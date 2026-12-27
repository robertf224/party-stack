import { definePin } from "@party-stack/ontology";
import { pinRecordKey, type ReplicaPins, type PinWrite, type PinRecord } from "@party-stack/ontology-replica";
import { Effect } from "effect";
import { type Manifest } from "./artifact";
import { documents, issues, tracks, trackById, type Installation, installedPin, libraryPin } from "./model";

// The controller owns just these families. Two apps in a shared group can
// retain the same query independently. Replica GC accounts for both owners.
const prefix = "daybreak/";
const content = definePin("audio", { query: trackById });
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

export const audioPin = (app: string, id: string) => ({
    ...content,
    name: prefix + app + "/audio",
    inputs: { id },
});
export function appDemand(manifest: Manifest) {
    return manifest.pins.map((key) => ({ ...sets[key], name: prefix + manifest.app + "/" + key }));
}

export function planPins(previous: readonly PinRecord[], desired: readonly PinWrite[]) {
    const current = new Map(previous.filter((p) => p.name.startsWith(prefix)).map((p) => [p.id, p]));
    const unique = new Map(desired.map((p) => [pinRecordKey(p), p]));
    const set = Array.from(unique)
        .filter(([key]) => !current.has(key))
        .map(([, value]) => value);
    const remove = Array.from(current.keys()).filter((id) => !unique.has(id));
    return { set, remove, current };
}

export const retain = Effect.fn("Desktop.retain")(function* (
    pins: ReplicaPins,
    desired: readonly PinWrite[]
) {
    const { set, remove, current } = planPins(yield* pins.list, desired);
    if (set.length || remove.length) yield* pins.update({ set, remove });
    return (pin: PinWrite) => current.get(pinRecordKey(pin));
});
