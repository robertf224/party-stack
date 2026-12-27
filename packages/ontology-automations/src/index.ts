import { installRule } from "./runner.js";
import type { Automation } from "./types.js";

export type {
    Automation,
    AutomationQuery,
    AutomationSnapshot,
    AutomationHandle,
    Occurrence,
    RunState,
} from "./types.js";
export { backendQuery } from "./backend.js";
export { ownedQuery } from "./owned.js";

/** Run a local Effect when a key enters the query. */
export const automate = <Row, E>(definition: Automation<Row, E>) => installRule(definition);
export { runAutomations } from "./release.js";
