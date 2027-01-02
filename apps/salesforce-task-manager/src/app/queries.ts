import { eq, ilike, queryBuilder } from "@party-stack/ontology/query";
import { query } from "../ontology/generated/query.js";
import type { MetaOntology } from "@party-stack/ontology";

export const recentTasks = (limit: number) =>
    query
        .from({ task: "Task" })
        .orderBy(({ task }) => task.CreatedDate, "desc")
        .limit(limit);

const metadata = queryBuilder<MetaOntology>();
export function actionSearch(text: string, exact: boolean) {
    const name = text.trim();
    const actions = metadata.from({ action: "ActionType" });
    if (exact && name) return actions.where(({ action }) => eq(action.name, name));
    const matches = name ? actions.where(({ action }) => ilike(action.name, `%${name}%`)) : actions;
    return matches.orderBy(({ action }) => action.name, "asc").limit(50);
}
