import { Effect } from "effect";
import { ManagedObjectConflict, OntologyStorageError } from "../errors.js";
import { Table, type Key } from "../model.js";
import { compiledModel } from "../ontology/model.js";
import { checked, fingerprint } from "./layout.js";
import type { ModuleInstallationOptions } from "./install.js";
import type { UpgradePlan } from "./plan.js";

export interface ManagedObject {
    readonly objectType: string;
    readonly key: Key;
    readonly desired: string;
    readonly installed: string;
    readonly definitions: Record<string, string>;
}

function affected(plan: UpgradePlan, name: string) {
    return plan.steps.some((step) => {
        const move = step.objects.get(name);
        return (
            !move ||
            step.rewrites.includes(name) ||
            Array.from(move.fields.paths).some(([before, after]) => before !== after)
        );
    });
}

const conflict = () =>
    new OntologyStorageError({
        operation: "module",
        reason: new ManagedObjectConflict({
            message: "Cannot migrate a managed object edited outside this deployment.",
        }),
    });

/** Keep a proof of the exact object produced by the authorized install
 * action. Only advance it through a schema change if the old row still
 * matches. Never use the live, possibly edited target as that proof. */
export function moduleInventory(namespace: string, runtimeNamespace: string) {
    const name = "party-stack:module:objects";
    const table = Table.make<ManagedObject>({
        name: namespace === runtimeNamespace ? name : JSON.stringify([name, namespace]),
    });
    const activate: NonNullable<ModuleInstallationOptions["activate"]> = Effect.fnUntraced(function* (
        tx,
        { plan },
        source
    ) {
        if (!source || !plan.steps.length) return;
        const stores = compiledModel(source).stores;
        const edits = new Map<string, ManagedObject>();
        const retired: Key[] = [];
        for (const { key: id, value: prior } of yield* tx.query(table)) {
            const { objectType, key } = prior;
            if (!affected(plan, objectType)) continue;
            const storage = stores.get(source.objects[objectType]!);
            if (!storage) return yield* conflict();
            const before = yield* tx.get(storage.table, key);
            if (!before || fingerprint(before) !== prior.installed) return yield* conflict();
            retired.push(id);
            const next = yield* checked(() => plan.migrateObject(objectType, before));
            if (!next) continue;
            const properties = { ...next.value };
            const definitions: Record<string, string> = Object.create(null);
            for (const [field, digest] of Object.entries(prior.definitions)) {
                const to = plan.translateProperty(objectType, [field])?.path[0];
                if (!to || !properties[to]) continue;
                if (fingerprint(before[field]) !== fingerprint(properties[to])) return yield* conflict();
                definitions[to] = digest;
                delete properties[to];
            }
            const target = JSON.stringify([next.objectType, key]);
            if (edits.has(target)) return yield* conflict();
            edits.set(target, {
                objectType: next.objectType,
                key,
                definitions,
                desired: fingerprint([properties, definitions]),
                installed: fingerprint(next.value),
            });
        }
        // Removing old keys first also supports a swap of two type names.
        for (const id of retired) yield* tx.delete(table, id);
        for (const [id, entry] of edits) {
            if (yield* tx.get(table, id)) return yield* conflict();
            yield* tx.put(table, id, entry);
        }
    });
    return { table, activate };
}
