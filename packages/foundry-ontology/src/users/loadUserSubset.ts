import { Users, type User } from "@osdk/foundry.admin";
import { BackendError } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { applyLensToObject, mapTargetPathToSourceWithLens, type Lens } from "@party-stack/ontology-spec";
import {
    evaluateQuery,
    filterOperand,
    inValues,
    type Filter,
    type Query,
} from "@party-stack/ontology-storage";
import { Schema, Redacted } from "effect";
import * as AsyncIterable from "../utils/AsyncIterable.js";
import { foundryUserProfilePictureAttachment } from "./foundryUser.js";
import type { Client } from "@party-stack/foundry-client";
import type { BackendSnapshot, SourceQueryPlan } from "@party-stack/ontology-backend";

const UserIdentity = Schema.Struct({ id: Schema.String });
const UserPage = Schema.Struct({
    data: Schema.Array(UserIdentity),
    nextPageToken: Schema.optional(Schema.String),
});
const UserBatch = Schema.Struct({ data: Schema.Record(Schema.String, UserIdentity) });
function checked<A>(schema: Schema.Decoder<unknown>, value: A): A {
    try {
        Schema.decodeUnknownSync(schema)(value);
        return value;
    } catch (cause) {
        throw new BackendError({
            operation: "foundry.users.loadSubset",
            kind: "InvalidResponse",
            message: "Foundry returned an invalid user response.",
            retryable: false,
            cause: Redacted.make(cause),
        });
    }
}

type Selection =
    | { type: "getBatch"; ids: string[]; paths: number[][] }
    | { type: "search"; term: string; paths: number[][] };

/** Choose only a safe candidate set. Every response is checked against the full query. */
function select(predicate: Filter, lens: Lens, path: number[] = []): Selection | undefined {
    if (predicate.kind === "and" || predicate.kind === "or") {
        const children = predicate.value.expressions.map((child, index) =>
            select(child, lens, [...path, index])
        );
        if (predicate.kind === "and") {
            // Use the same tightest key constraint that determined the read budget.
            let smallest: Extract<Selection, { type: "getBatch" }> | undefined;
            for (const child of children)
                if (child?.type === "getBatch" && (!smallest || child.ids.length < smallest.ids.length))
                    smallest = child;
            return smallest ?? children.find(Boolean);
        }
        if (children.some((child) => !child)) return;
        if (children.every((child) => child?.type === "getBatch"))
            return {
                type: "getBatch",
                ids: [...new Set(children.flatMap((child) => child.ids))],
                paths: children.flatMap((child) => child.paths),
            };
        const first = children[0];
        if (
            first?.type === "search" &&
            children.every((child) => child?.type === "search" && child.term === first.term)
        )
            return { ...first, paths: children.flatMap((child) => child!.paths) };
        return;
    }
    if (
        predicate.kind !== "eq" &&
        predicate.kind !== "in" &&
        predicate.kind !== "like" &&
        predicate.kind !== "ilike"
    )
        return;
    let left = filterOperand(predicate.value.left);
    let right = filterOperand(predicate.value.right);
    if (predicate.kind === "eq" && left?.kind !== "field" && right?.kind === "field")
        [left, right] = [right, left];
    if (left?.kind !== "field") return;
    const value = right?.kind === "literal" ? right.value : undefined;
    const source = mapTargetPathToSourceWithLens(left.field.path, lens).join(".");
    if (source === "id") {
        if (predicate.kind === "eq" && typeof value === "string")
            return { type: "getBatch", ids: [value], paths: [path] };
        const values = predicate.kind === "in" ? inValues(predicate) : undefined;
        if (values?.every((value) => typeof value === "string"))
            return { type: "getBatch", ids: [...new Set(values)], paths: [path] };
    }
    if (
        (predicate.kind === "like" || predicate.kind === "ilike") &&
        typeof value === "string" &&
        ["username", "givenName", "familyName"].includes(source)
    ) {
        // Admin search is case-insensitive prefix matching across all name fields.
        // Complex patterns must not become a narrower, incorrect search term.
        const term = value.slice(0, -1);
        if (value.endsWith("%") && term.length > 0 && !/[%_\\]/.test(term))
            return { type: "search", term, paths: [path] };
    }
}

function placements(
    predicate: Filter | undefined,
    selection: Selection | undefined
): SourceQueryPlan["predicates"] {
    const selected = new Set(selection?.paths.map((path) => JSON.stringify(path)));
    const result: SourceQueryPlan["predicates"][number][] = [];
    const visit = (predicate: Filter, path: number[]) => {
        if (predicate.kind === "and" || predicate.kind === "or")
            predicate.value.expressions.forEach((child, index) => visit(child, [...path, index]));
        else if (predicate.kind === "not") visit(predicate.value.expression, [...path, 0]);
        else
            result.push({
                path,
                execution: selected.has(JSON.stringify(path))
                    ? selection?.type === "getBatch"
                        ? "source"
                        : "candidate"
                    : "engine",
            });
    };
    if (predicate) visit(predicate, []);
    return result;
}

/** Stop on the first page over `maxRows` and report its full count so the backend can refuse the read. */
export async function loadUserSubset(
    client: Client,
    objectType: string,
    lens: Lens,
    query: Query,
    signal: AbortSignal,
    maxRows?: number
): Promise<BackendSnapshot> {
    signal.throwIfAborted();
    evaluateQuery([], query);
    if (query.limit === 0) return { rows: [], complete: true, fetchedRows: 0 };
    const requestClient = {
        ...client,
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            client.fetch(input, {
                ...init,
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            }),
    };
    const selection = query.where ? select(query.where, lens) : undefined;
    const users: User[] = [];
    const batches: string[][] = [];
    if (maxRows !== undefined && maxRows !== Infinity && (!Number.isSafeInteger(maxRows) || maxRows < 0))
        throw new BackendError({
            kind: "InvalidRequest",
            operation: "foundry.users.loadSubset",
            message: "maxRows must be a nonnegative integer or Infinity.",
            retryable: false,
        });
    const most = maxRows === undefined ? Infinity : maxRows + 1;
    const overflow = (fetchedRows: number): BackendSnapshot => {
        signal.throwIfAborted();
        return { rows: [], complete: false, fetchedRows };
    };
    if (selection?.type === "getBatch") {
        // A missing ID consumes no rows. Advance by the IDs requested and size each
        // subsequent batch by the number of users actually returned.
        let start = 0;
        while (start < selection.ids.length) {
            const ids = selection.ids.slice(start, start + Math.min(500, most - users.length));
            start += ids.length;
            batches.push(ids);
            signal.throwIfAborted();
            const response = await Users.getBatch(
                requestClient,
                ids.map((userId) => ({ userId }))
            );
            checked(UserBatch, response);
            users.push(...Object.values(response.data));
            if (users.length >= most) return overflow(users.length);
        }
    } else {
        let fetchedRows = 0;
        const pages = AsyncIterable.fromPagination(
            async (pageSize, pageToken: string | undefined) => {
                signal.throwIfAborted();
                const size = most === Infinity ? {} : { pageSize };
                const page =
                    selection?.type === "search"
                        ? await Users.search(requestClient, {
                              where: { type: "queryString", value: selection.term },
                              pageToken,
                              ...size,
                          })
                        : await Users.list(requestClient, { pageToken, ...size });
                return checked(UserPage, page);
            },
            (page) => page.nextPageToken,
            (page) => {
                // Admin may send a larger page than requested. Count it before keeping any of it.
                fetchedRows += page.data.length;
                return page.data;
            },
            500,
            most
        );
        for await (const user of pages) {
            if (fetchedRows >= most) return overflow(fetchedRows);
            users.push(user);
        }
    }
    signal.throwIfAborted();
    const rows = users.map((user) => ({
        key: user.id,
        value: applyLensToObject(
            { ...user, profilePicture: foundryUserProfilePictureAttachment(user.id) },
            lens
        ),
    }));
    return {
        rows,
        fulfilledSubset: objectSubset(objectType, selection ? { where: query.where } : {}),
        complete: true,
        fetchedRows: users.length,
        pushdown: {
            source: "Foundry users",
            predicates: placements(query.where, selection),
            sorting: query.orderBy?.length ? "engine" : "none",
            pagination:
                query.limit !== undefined || query.offset !== undefined || query.after ? "engine" : "none",
            rechecksFilter: Boolean(query.where),
            native: {
                language: "json",
                text: JSON.stringify(
                    selection?.type === "getBatch"
                        ? {
                              operation: "Users.getBatch",
                              batches: batches.map((ids) => ids.map((userId) => ({ userId }))),
                          }
                        : selection?.type === "search"
                          ? {
                                operation: "Users.search",
                                where: { type: "queryString", value: selection.term },
                            }
                          : { operation: "Users.list" },
                    null,
                    2
                ),
            },
        },
    };
}
