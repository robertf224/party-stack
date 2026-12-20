import { Effect } from "effect";
import { configurationError } from "../errors.js";
import { columnLayouts } from "./columns.js";
import { prepareInstallation } from "./layout.js";
import type { TablesService } from "../tables.js";
import type { ColumnLayout } from "./columns.js";
import type { ModuleState, ModuleRequest, Prepared, RevisionGuard } from "./layout.js";

/** All the logical and physical identities a store needs to prepare this
 * transition. The descriptor is serializable and contains no row data. */
export interface StorageChange {
    readonly namespace: string;
    readonly module: ModuleRequest["module"];
    readonly source: { readonly state: ModuleState; readonly columns: readonly ColumnLayout[] };
    readonly target: { readonly state: ModuleState; readonly columns: readonly ColumnLayout[] };
}

export const storageChange = (prepared: Prepared): StorageChange => ({
    namespace: prepared.model.namespace,
    module: prepared.plan.module,
    source: {
        state: prepared.previous!,
        columns: columnLayouts({ state: prepared.previous!, model: prepared.source! }),
    },
    target: { state: prepared.state, columns: columnLayouts(prepared) },
});

/** Read-only preview, for instance to plan publication membership for a
 * future set of physical tables. A subsequent deployment rechecks the guard. */
export const planStorageChange = Effect.fn("Module.planStorageChange")(function* (
    options: Omit<ModuleRequest, "expected" | "adopt"> & { tables: TablesService; expected: RevisionGuard }
) {
    const plan = yield* options.tables.read((tx) => prepareInstallation(tx, options));
    if (!plan.previous || !plan.source)
        return yield* configurationError("module", "Storage changes require an installed module.");
    return storageChange(plan);
});
