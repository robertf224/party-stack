import { BackendError, supportsActionRetry } from "@party-stack/ontology-backend";
import { type SubscriptionDefinition, type OntologyIR, type QueryDocument } from "@party-stack/ontology-spec";
import { validateSubscription } from "@party-stack/ontology-spec/effect";
import { Runtime } from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { backendDocument } from "./backend.js";
import { dispatchAction, receiptWindow, sourceIssue, type SubscriptionSource } from "./delivery.js";
import { fingerprint } from "./identity.js";
import { ownedDocument } from "./owned.js";
import { installRule, lastTick } from "./runner.js";
import type { Signal } from "./observation.js";
import type { Table } from "@party-stack/ontology-storage/tables";

type Row = Record<string, unknown>;

export const invalid = (message: string) =>
    new BackendError({ operation: "subscription", kind: "InvalidConfiguration", message, retryable: false });

function checkSource(ir: OntologyIR, source: SubscriptionSource) {
    const issue = sourceIssue(ir, source);
    if (issue) throw invalid(issue);
}

function observedQuery<T>(
    ir: OntologyIR,
    source: SubscriptionSource,
    document: QueryDocument,
    root: string,
    targeted: boolean
) {
    const { backend, owner } = source;
    const project = (result: Row) => {
        const rows = result[root];
        if (!Array.isArray(rows)) throw new TypeError("Missing subscription query result.");
        return rows as T[];
    };
    return owner
        ? ownedDocument(owner, backend, document, project, targeted, source.maintain)
        : backendDocument(backend, ir, document, project, source.recheckMs);
}

type Plan = Exclude<ReturnType<typeof validateSubscription>, { kind: "once" }>;
/** The clock is a one-row relation. No timer per occurrence and no drift
 * from actual dispatch time. The same membership engine handles retries. */
export function intervalQuery(intervalMs: number, previous?: ReturnType<typeof lastTick>) {
    const read = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const prior = previous && (yield* previous);
        const latest = Math.floor(now / intervalMs) * intervalMs;
        // A new tick can replace missed ticks, never an action whose outcome
        // is still unknown. Finish that receipt first, then catch up once.
        if (prior?.retry !== undefined && prior.tick < latest)
            return { rows: [{ tick: String(prior.tick) }], next: Math.max(prior.retry, now) };
        const tick = Math.max(prior?.tick ?? latest, latest);
        const next = tick + intervalMs;
        return { rows: [{ tick: String(tick) }], next: Number.isSafeInteger(next) ? next : undefined };
    });
    return { read, observe: () => Effect.void };
}
export function entryKey(plan: Plan) {
    return (row: Row) => {
        if (plan.kind === "onSchedule") return String(row.tick);
        const key = row[plan.key];
        return plan.keyType === "integer"
            ? Number.isSafeInteger(key)
                ? String(key)
                : ""
            : typeof key === "string"
              ? key
              : "";
    };
}
export function prepareRule(
    ir: OntologyIR,
    source: SubscriptionSource,
    name: string,
    rule: SubscriptionDefinition,
    guard?: Effect.Effect<void, BackendError>,
    managed?: Table<Signal>
) {
    const { backend } = source;
    checkSource(ir, source);
    const plan = validateSubscription(ir, rule);
    if (plan.kind === "once") throw invalid("Use a single delivery for this subscription.");
    const { action } = plan;
    const receipts = source.owner?.externalReceipts?.get(action.name);
    if (!receipts && !supportsActionRetry(backend, action.name))
        throw invalid("The action must accept idempotent retries.");
    const parameters = (row: Row) =>
        plan.kind === "onSchedule"
            ? plan.parameters
            : Object.fromEntries(
                  action.parameters.flatMap(({ name }) =>
                      Object.hasOwn(row, name) ? [[name, row[name]]] : []
                  )
              );
    const key = entryKey(plan);
    return Effect.flatMap(Runtime, ({ tables }) => {
        const query =
            plan.kind === "onSchedule"
                ? intervalQuery(plan.intervalMs, lastTick(tables, name))
                : observedQuery<Row>(ir, source, plan.query, plan.root.name, true);
        // An ordered head is a bounded unit of work. Let the scheduler
        // serve other owners before taking a fresh window of replacements.
        const limit = plan.kind === "onSchedule" ? undefined : plan.root.query.page?.limit;
        const batchSize = limit === undefined ? undefined : Math.max(1, Math.min(32, limit));
        return installRule<Row, BackendError>(
            {
                name,
                query,
                key,
                batchSize,
                concurrency:
                    plan.kind === "onSchedule" || !plan.concurrency
                        ? undefined
                        : Math.min(plan.concurrency, batchSize ?? Infinity),
                changesOnly: plan.kind === "onChange",
                revision: plan.kind === "onChange" ? fingerprint : undefined,
                exit:
                    plan.kind === "onExit"
                        ? (id) => ({ [plan.key]: plan.keyType === "integer" ? Number(id) : id })
                        : undefined,
                run: (row, { id }, replay) =>
                    dispatchAction(
                        backend,
                        { name: action.name, id, parameters: parameters(row) },
                        replay,
                        source.owner,
                        guard
                    ),
            },
            {
                signature: (row) =>
                    fingerprint([
                        backend.sourceId,
                        action.name,
                        parameters(row),
                        ...(receipts ? [receipts.sourceId] : []),
                    ]),
                windowMs: Math.min(receiptWindow(source), receipts?.resultRetentionMs ?? Infinity),
            },
            managed
        );
    });
}
