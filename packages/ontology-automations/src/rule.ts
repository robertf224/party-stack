import {
    BackendError,
    supportsActionRetry,
    type OntologyBackendService,
} from "@party-stack/ontology-backend";
import {
    analyzeAutomation,
    type AutomationDefinition,
    type OntologyIR,
    type QueryDocument,
} from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { backendDocument } from "./backend.js";
import { fingerprint } from "./identity.js";
import { ownedDocument } from "./owned.js";
import { installRule } from "./runner.js";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";

type Row = Record<string, unknown>;

export type AutomationSource = {
    /** The service principal's authorized backend, for both reads and actions. */
    readonly backend: OntologyBackendService;
    /** Stable across activations. Change this when replacing a principal or upstream instance. */
    readonly identity: string;
} & (
    | { readonly owner: OwnedBackendService; readonly recheckMs?: never }
    | { readonly owner?: never; readonly recheckMs: number }
);
export const invalid = (message: string) =>
    new BackendError({ operation: "automation", kind: "InvalidConfiguration", message, retryable: false });

export function checkSource(ir: OntologyIR, source: AutomationSource) {
    const { backend, owner } = source;
    if (owner && backend.sourceId !== owner.sourceId)
        throw invalid("Automation reads and notifications must share an authority.");
    if (
        !source.identity.trim() ||
        (owner === backend &&
            (ir.policy || ir.context || owner.storage.ir.policy || owner.storage.ir.context))
    )
        throw invalid("Provide a stable, authorized automation principal.");
}

export function automationQuery<T>(
    ir: OntologyIR,
    source: AutomationSource,
    document: QueryDocument,
    root: string,
    targeted: boolean
) {
    const { backend, owner } = source;
    const project = (result: Row) => {
        const rows = result[root];
        if (!Array.isArray(rows)) throw new TypeError("Missing automation query result.");
        return rows as T[];
    };
    return owner
        ? ownedDocument(owner, backend, document, project, targeted)
        : backendDocument(backend, ir, document, project, source.recheckMs);
}

export function prepareRule(
    ir: OntologyIR,
    source: AutomationSource,
    name: string,
    rule: AutomationDefinition,
    beforeDispatch: Effect.Effect<void, BackendError> = Effect.void
) {
    const { backend } = source;
    const { root, action, keyType } = analyzeAutomation(ir, rule);
    if (!supportsActionRetry(backend, action.name))
        throw invalid("The action must accept idempotent retries.");
    const query = automationQuery<Row>(ir, source, rule.query, root.name, true);
    const parameters = (row: Row) =>
        Object.fromEntries(
            action.parameters.flatMap(({ name }) => (Object.hasOwn(row, name) ? [[name, row[name]]] : []))
        );
    const key =
        keyType === "integer"
            ? (row: Row) => (Number.isSafeInteger(row[rule.key]) ? String(row[rule.key]) : "")
            : rule.key;
    return installRule<Row, BackendError>(
        {
            name,
            query,
            key,
            run: (row, { id }) =>
                Effect.andThen(beforeDispatch, () =>
                    backend.applyAction({ name: action.name, id, parameters: parameters(row) })
                ),
            retryable: (e: BackendError) => e.retryable,
        },
        (row) => fingerprint(parameters(row))
    );
}
