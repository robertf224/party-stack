import { Folders, Resources } from "@osdk/foundry.filesystem";
import { BackendError } from "@party-stack/ontology-backend";
import { Schema } from "effect";
import { fromPagination } from "../utils/AsyncIterable.js";
import { decodeResponse, invalidResponse } from "../utils/response.js";
import { withRequestSignal } from "../utils/withRequestSignal.js";
import { rid, type draftFoundryMonitor } from "./monitor.js";
import type { Client } from "@party-stack/foundry-client";

const operation = "foundry.automate.read";
const id = Schema.String.check(Schema.makeFilter((v) => rid(v) || "Expected a resource RID."));
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const locator = Schema.Struct({ rid: id, version, branchRid: Schema.optional(Schema.NullOr(Schema.String)) });
const validation = Schema.Struct({
    errors: Schema.Array(Schema.Unknown),
    projectScopeIssues: Schema.Array(Schema.Unknown),
});
const created = Schema.Struct({ locator, failures: Schema.Array(Schema.Unknown) });
const monitors = Schema.Struct({
    monitors: Schema.Record(
        Schema.String,
        Schema.Struct({
            version,
            metadata: Schema.Struct({ rid: id, branchRid: Schema.optional(Schema.NullOr(Schema.String)) }),
        })
    ),
});
const resource = Schema.Struct({
    rid: id,
    parentFolderRid: id,
    displayName: Schema.String,
    type: Schema.String,
    trashStatus: Schema.String,
});
const resources = Schema.Struct({ data: Schema.Record(Schema.String, resource) });
const children = Schema.Struct({
    data: Schema.Array(resource),
    nextPageToken: Schema.optional(Schema.NonEmptyString),
});
type Entry = typeof resource.Type;
type Draft = ReturnType<typeof draftFoundryMonitor>;

/** All reads are scoped to direct, active children of the configured folder,
 * including point lookups. Use the account's SDK client for Compass. The
 * monitor service has its own Conjure prefix and no exported JS client. */
export function registry(client: Client, fetch: typeof globalThis.fetch, api: URL, parentRid: string) {
    const request = async (
        path: "monitors" | "monitors-getMonitors" | "validate-create",
        body: unknown,
        signal: AbortSignal
    ) => {
        const write = path === "monitors";
        const service = path === "validate-create" ? "validation" : "registry";
        const response = await fetch(new URL(service + "/v0/" + path, api), {
            method: path === "monitors-getMonitors" ? "PUT" : "POST",
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            redirect: "error",
            signal,
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            const status = response.status;
            const denied = status === 401 || status === 403;
            // Even HTTP 400 can follow creation of a Compass entry without a
            // corresponding monitor. Never assume it's safe to repeat that POST.
            const uncertain = write && !denied && ![404, 409, 422, 429].includes(status);
            throw new BackendError({
                operation: "foundry.automate." + path,
                kind:
                    status === 401
                        ? "Unauthenticated"
                        : denied
                          ? "Forbidden"
                          : status === 404
                            ? "NotFound"
                            : status === 409
                              ? "Conflict"
                              : status === 429
                                ? "RateLimited"
                                : status === 400 || status === 422
                                  ? "InvalidRequest"
                                  : "Unavailable",
                message:
                    "Monitor request failed (HTTP " +
                    status +
                    ")." +
                    (uncertain ? " Inspect the folder before retrying." : ""),
                retryable: !write && (status === 429 || status >= 500),
                ...(write && {
                    actionOutcome: uncertain ? ("unknown" as const) : ("not-committed" as const),
                }),
            });
        }
        try {
            const result: unknown = await response.json();
            return result;
        } catch (cause) {
            throw invalidResponse("foundry.automate." + path, cause);
        }
    };

    async function validate(draft: Draft, signal: AbortSignal) {
        return decodeResponse(
            "foundry.automate.validate-create",
            validation,
            await request("validate-create", { request: draft }, signal)
        );
    }

    async function create(draft: Draft, signal: AbortSignal) {
        const result = Schema.decodeUnknownSync(created)(await request("monitors", draft, signal));
        if (result.locator.branchRid != null || result.failures.length)
            throw new TypeError("Unconfirmed native monitor.");
        return result.locator;
    }

    async function read(ids: readonly string[] | undefined, budget: number, signal: AbortSignal) {
        const session: Client = withRequestSignal(client, signal);
        const entries = new Map<string, Entry>();
        let fetchedRows = 0;
        const add = (item: Entry) => {
            fetchedRows++;
            if (
                item.parentFolderRid !== parentRid ||
                item.type !== "OBJECT_SENTINEL_MONITOR" ||
                item.trashStatus !== "NOT_TRASHED"
            )
                return;
            entries.set(item.rid, item);
        };
        if (ids) {
            const size = Math.min(1000, budget + 1);
            for (let i = 0; i < ids.length && fetchedRows <= budget; i += size) {
                const batch = ids.slice(i, i + size);
                const result = decodeResponse(
                    operation,
                    resources,
                    await Resources.getBatch(
                        session,
                        batch.map((resourceRid) => ({ resourceRid }))
                    )
                );
                const values = Object.entries(result.data);
                const expected = new Set(batch);
                for (const [key, entry] of values) {
                    if (!expected.has(key) || key !== entry.rid) throw invalidResponse(operation);
                    add(entry);
                }
            }
        } else {
            const pages = fromPagination(
                async (pageSize, pageToken?: string) =>
                    decodeResponse(
                        operation,
                        children,
                        await Folders.children(session, parentRid, { pageSize, pageToken })
                    ),
                (page) => page.nextPageToken,
                (page) => page.data,
                100,
                budget + 1
            );
            for await (const entry of pages) {
                add(entry);
                if (fetchedRows > budget) break;
            }
        }
        const rows: {
            key: string;
            value: { id: string; title: string; subscription: { subscriptionId: string } };
        }[] = [];
        if (fetchedRows > budget) return { fetchedRows, rows, complete: false };
        const all = [...entries.keys()];
        for (let i = 0; i < all.length; i += 50) {
            const monitorRids = all.slice(i, i + 50);
            const result = decodeResponse(
                operation,
                monitors,
                await request("monitors-getMonitors", { monitorRids }, signal)
            );
            for (const key of monitorRids) {
                const monitor = result.monitors[key];
                // A Compass listing alone is insufficient evidence of access.
                if (!monitor) continue;
                if (monitor.metadata.rid !== key || monitor.metadata.branchRid != null)
                    throw invalidResponse(operation);
                rows.push({
                    key,
                    value: {
                        id: key,
                        title: entries.get(key)!.displayName,
                        subscription: { subscriptionId: JSON.stringify([api.origin, key, monitor.version]) },
                    },
                });
            }
        }
        return { rows, complete: true, fetchedRows };
    }
    return { validate, create, read };
}
