import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import {
    analyzeAutomation,
    type AutomationDefinition,
    type OntologyIR,
    type QueryDocument,
} from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { backendDocument } from "./backend.js";
import { dispatchAction, receiptWindow, sourceIssue, type AutomationSource } from "./delivery.js";
import { fingerprint } from "./identity.js";
import { ownedDocument } from "./owned.js";
import { installRule } from "./runner.js";

type Row = Record<string, unknown>;

export const invalid = (message: string) =>
    new BackendError({ operation: "automation", kind: "InvalidConfiguration", message, retryable: false });

export function checkSource(ir: OntologyIR, source: AutomationSource) {
    const issue = sourceIssue(ir, source);
    if (issue) throw invalid(issue);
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

// Changing throughput alone preserves receipt and membership identity.
export function trigger({ concurrency: _concurrency, ...rule }: AutomationDefinition) {
    return rule;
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
            concurrency: rule.concurrency,
            run: (row, { id }, replay) =>
                Effect.andThen(beforeDispatch, () =>
                    dispatchAction(backend, { name: action.name, id, parameters: parameters(row) }, replay)
                ),
        },
        {
            signature: (row) => fingerprint([backend.sourceId, action.name, parameters(row)]),
            windowMs: receiptWindow(source),
        }
    );
}
