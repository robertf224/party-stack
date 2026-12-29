import { collectReferences, type Key } from "@party-stack/ontology-storage";
import { moduleObjects, planObjectAction, type ModuleObject } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { attempt, failure, identity } from "./deployments.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

interface Managed {
    readonly objectType: string;
    readonly key: Key;
    readonly desired: string;
    readonly installed: string;
    readonly definitions: Record<string, string>;
}

const conflict = () =>
    failure(
        "Conflict",
        "A managed object collides with existing data or was edited outside this deployment."
    );

/** Object keys in a release are canonicalized for hashing. Derive the
 * actual installation order from declared references, including nested
 * values. Existing rows are available immediately, even in a cycle. */
type Row = Pick<ModuleObject, "objectType" | "key" | "properties">;
function orderForInstallation<T extends Row>(
    manifest: ReleaseManifest,
    wanted: ReadonlyMap<string, T>,
    existing: ReadonlySet<string>,
    retiring?: ReadonlySet<string>
): Array<[string, T]> {
    const ir = manifest.ontology;
    const properties = new Map(ir.objectTypes.map((t) => [t.name, t.properties]));
    const ready: string[] = [];
    const pending = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const [id, object] of wanted) {
        const dependencies = new Set<string>();
        for (const field of properties.get(object.objectType) ?? []) {
            for (const key of collectReferences(ir, field.type, object.properties[field.name], (leaf, item) =>
                leaf.kind === "objectReference" ? JSON.stringify([leaf.value.objectType, item]) : undefined
            )) {
                if (retiring?.has(key))
                    throw new TypeError("A managed object still refers to a retired row.");
                if (wanted.has(key) && !existing.has(key)) dependencies.add(key);
            }
        }
        if (!dependencies.size) ready.push(id);
        else pending.set(id, dependencies.size);
        for (const key of dependencies) {
            const list = dependents.get(key);
            if (list) list.push(id);
            else dependents.set(key, [id]);
        }
    }
    for (const key of ready) {
        for (const dependent of dependents.get(key) ?? []) {
            const count = pending.get(dependent)! - 1;
            if (!count) ready.push(dependent);
            pending.set(dependent, count);
        }
    }
    if (ready.length !== wanted.size)
        throw new TypeError("Managed objects cannot form a cycle of new references.");
    return ready.map((id) => [id, wanted.get(id)!]);
}

/** The inventory proves ownership, never permission. Every change goes
 * through an ordinary action on the installer's fresh view. Its writes,
 * subscriptions, journal and inventory commit in one native transaction. */
export const reconcileObjects = Effect.fn("Host.objects")(function* (
    owner: OwnedBackendService,
    manifest: ReleaseManifest,
    installer?: Effect.Effect<{ backend: OntologyBackendService }, BackendError>
) {
    const { tables, namespace } = yield* Runtime;
    const name = "party-stack:module:objects";
    const inventory = Table.make<Managed>({
        name: owner.storage.namespace === namespace ? name : JSON.stringify([name, owner.storage.namespace]),
    });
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
    // Avoid opening an installer view on unchanged cold starts. Recheck the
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
                "No compatible " + operation + " action for " + target.objectType + "."
            );
            const receipt = yield* backend.applyAction({ ...action, id: crypto.randomUUID() });
            if (receipt.outcome !== "committed") return yield* conflict();
        });
    yield* owner.storage.transaction((tx) =>
        Effect.gen(function* () {
            const known = yield* tables.query(inventory);
            const retiring = new Map<string, Row>();
            const existing = new Set<string>();
            for (const { key: id, value: item } of known) {
                if (wanted.has(String(id))) {
                    existing.add(String(id));
                    continue;
                }
                if (manifest.ontology.objectTypes.some((t) => t.name === item.objectType)) {
                    const current = yield* tx.get(item.objectType, item.key, { forUpdate: true });
                    if (!current || identity(current) !== item.installed) return yield* conflict();
                    retiring.set(String(id), { ...item, properties: current });
                }
                yield* tables.delete(inventory, id);
            }
            const ordered = yield* attempt(
                () => orderForInstallation(manifest, wanted, existing, new Set(retiring.keys())),
                "Cannot install cyclic or dangling managed object references."
            );
            const removed = yield* attempt(
                () => orderForInstallation(manifest, retiring, new Set()).reverse(),
                "Cannot remove cyclic managed object references."
            );
            for (const [id, object] of ordered) {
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
            // Move surviving links first. Remove dependents before their targets.
            for (const [, item] of removed) {
                const current = yield* tx.get(item.objectType, item.key, { forUpdate: true });
                if (!current || identity(current) !== identity(item.properties)) return yield* conflict();
                yield* apply(item, "deleteObject");
                if (yield* tx.get(item.objectType, item.key)) return yield* conflict();
            }
        })
    );
});
