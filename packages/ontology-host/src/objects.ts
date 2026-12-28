import { moduleObjects, planObjectAction, type ModuleObject } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { attempt, failure, identity } from "./deployments.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ReleaseManifest } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

interface Managed {
    readonly objectType: string;
    readonly key: Key;
    readonly desired: string;
    readonly installed: string;
    readonly definitions: Record<string, string>;
}
const inventory = Table.make<Managed>({ name: "party-stack:module:objects" });
const conflict = () =>
    failure(
        "Conflict",
        "A managed object collides with existing data or was edited outside this deployment."
    );

/** The inventory proves ownership, never permission. Every change goes
 * through an ordinary action on the installer's fresh view. Its writes,
 * subscriptions, journal and inventory commit in one native transaction. */
export const reconcileObjects = Effect.fn("Host.objects")(function* (
    owner: OwnedBackendService,
    manifest: ReleaseManifest,
    installer?: Effect.Effect<{ backend: OntologyBackendService }, BackendError>
) {
    const { tables } = yield* Runtime;
    const wanted = new Map(
        moduleObjects(manifest).map((object) => {
            const { objectType, key, properties, subscriptions } = object;
            const definitions = Object.fromEntries(
                Object.entries(subscriptions).map(([name, rule]) => [name, identity(rule)])
            );
            return [
                JSON.stringify([objectType, key]),
                { ...object, definitions, desired: identity([properties, definitions]) },
            ] as const;
        })
    );
    // Avoid resolving credentials on unchanged cold starts. Recheck the
    // inventory under lock before issuing any writes.
    const recorded = yield* tables.query(inventory);
    if (
        recorded.length === wanted.size &&
        recorded.every(({ key, value }) => wanted.get(String(key))?.desired === value.desired)
    )
        return;
    if (!installer) return yield* failure("Forbidden", "Managed changes require the installer.");
    const { backend } = yield* installer;
    const apply = (
        target: Pick<ModuleObject, "objectType" | "key">,
        operation: Parameters<typeof planObjectAction>[2],
        properties?: ModuleObject["properties"],
        subscriptions?: ModuleObject["subscriptions"]
    ) =>
        Effect.gen(function* () {
            const action = yield* attempt(
                () => planObjectAction(manifest, target, operation, properties, subscriptions),
                "Expected a unique " + operation + " action for " + target.objectType + "."
            );
            const receipt = yield* backend.applyAction({ ...action, id: crypto.randomUUID() });
            if (receipt.outcome !== "committed") return yield* conflict();
        });
    yield* owner.storage.transaction((tx) =>
        Effect.gen(function* () {
            for (const { key: id, value: item } of yield* tables.query(inventory)) {
                if (wanted.has(String(id))) continue;
                if (manifest.ontology.objectTypes.some((t) => t.name === item.objectType)) {
                    const current = yield* tx.get(item.objectType, item.key, { forUpdate: true });
                    if (!current || identity(current) !== item.installed) return yield* conflict();
                    yield* apply(item, "deleteObject");
                    if (yield* tx.get(item.objectType, item.key)) return yield* conflict();
                }
                yield* tables.delete(inventory, id);
            }
            for (const [id, object] of wanted) {
                const { objectType, key, properties, subscriptions, definitions, desired } = object;
                const previous = yield* tables.get(inventory, id, { forUpdate: true });
                if (previous?.desired === desired) continue;
                const current = yield* tx.get(objectType, key, { forUpdate: true });
                if (current ? !previous || identity(current) !== previous.installed : previous)
                    return yield* conflict();
                if (current) {
                    const changed = Object.fromEntries(
                        Object.entries(properties).filter(
                            ([k, v]) => identity([current[k]]) !== identity([v])
                        )
                    );
                    const replace = Object.fromEntries(
                        Object.entries(subscriptions).filter(
                            ([k]) => previous!.definitions[k] !== definitions[k]
                        )
                    );
                    yield* apply(object, "updateObject", changed, replace);
                } else yield* apply(object, "createObject", properties, subscriptions);
                const installed = yield* tx.get(objectType, key);
                if (!installed) return yield* conflict();
                const expected = { ...properties };
                for (const field of Object.keys(subscriptions)) {
                    if (!installed[field]) return yield* conflict();
                    expected[field] = installed[field];
                }
                // Bindings or defaults must never silently install different values.
                if (identity(expected) !== identity(installed)) return yield* conflict();
                yield* tables.put(inventory, id, {
                    objectType,
                    key,
                    desired,
                    installed: identity(installed),
                    definitions,
                });
            }
        })
    );
});
