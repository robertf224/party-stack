import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Redacted } from "effect";
import { toBackendError } from "../salesforceErrors.js";
import { buildSoqlQuery } from "./soql.js";
import type { CompiledSoqlFilter } from "./soql.js";
import type { SalesforceClientService } from "@party-stack/salesforce-client";

type SalesforceObject = Record<string, unknown>;

const OPERATION = "salesforce.loadSubset";

/** Shared SOQL transport; query compilation and collection materialization live outside it. */
export const searchSalesforceObjects = Effect.fnUntraced(function* (
    client: SalesforceClientService,
    objectType: string,
    selectedProperties: string[],
    opts: {
        where?: CompiledSoqlFilter;
        orderBy?: string;
        offset?: number;
        limit?: number;
    },
    decodeObject: (object: SalesforceObject) => SalesforceObject = (object) => object
): Effect.fn.Return<SalesforceObject[], BackendError> {
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const limit = opts.limit === undefined ? undefined : Math.max(0, Math.trunc(opts.limit));
    if (limit === 0 || opts.where?.alwaysFalse) return [];
    // Salesforce OFFSET max is 2000. Prefer locator pagination for deep reads and
    // only push OFFSET when the caller requested a small local window.
    const canPushOffset = offset > 0 && offset <= 2000 && (limit === undefined || offset + limit <= 2000);
    const soql = buildSoqlQuery({
        objectType,
        selectedProperties,
        where: opts.where,
        orderBy: opts.orderBy,
        limit: limit === undefined ? undefined : offset + limit,
        offset: canPushOffset ? offset : undefined,
    });
    const wanted = limit === undefined ? Infinity : canPushOffset ? limit : offset + limit;

    const records: SalesforceObject[] = [];
    const visited = new Set<string>();
    let page = yield* client.query(soql).pipe(Effect.mapError(toBackendError(OPERATION)));
    while (true) {
        records.push(...page.records);
        if (page.done || records.length >= wanted) break;
        const next = page.nextRecordsUrl;
        if (next === undefined)
            return yield* new BackendError({
                operation: OPERATION,
                kind: "InvalidResponse",
                retryable: false,
                message: "Salesforce returned an incomplete page without a query locator.",
            });
        if (visited.has(next))
            return yield* new BackendError({
                operation: "provider.pagination",
                kind: "InvalidResponse",
                message: "The provider repeated a pagination cursor.",
                retryable: false,
            });
        visited.add(next);
        page = yield* client.queryMore(next).pipe(Effect.mapError(toBackendError(OPERATION)));
    }

    const fetched = records.slice(0, wanted);
    const sliced = canPushOffset
        ? fetched
        : fetched.slice(offset, limit === undefined ? undefined : offset + limit);
    return yield* Effect.try({
        try: () => sliced.map(decodeObject),
        catch: (cause) =>
            new BackendError({
                operation: OPERATION,
                kind: "InvalidResponse",
                message: "Salesforce returned an invalid row.",
                retryable: false,
                cause: Redacted.make(cause),
            }),
    });
});
