import { GroupMembers, GroupMemberships } from "@osdk/foundry.admin";
import { BackendError, type BackendSnapshot } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { candidateKeys, rebindFilter, rowBinding, type Query } from "@party-stack/ontology-storage";
import { Schema } from "effect";
import { fromPagination } from "../utils/AsyncIterable.js";
import { decodeResponse } from "../utils/response.js";
import { withRequestSignal } from "../utils/withRequestSignal.js";
import type { Client } from "@party-stack/foundry-client";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

const operation = "foundry.admin.memberships";
const page = { nextPageToken: Schema.optional(Schema.NonEmptyString) };
const groups = Schema.Struct({
    ...page,
    data: Schema.Array(Schema.Struct({ groupId: Schema.NonEmptyString })),
});
const members = Schema.Struct({
    ...page,
    data: Schema.Array(
        Schema.Struct({
            principalType: Schema.Literals(["USER", "GROUP"]),
            principalId: Schema.NonEmptyString,
        })
    ),
});
type Page = typeof members.Type | typeof groups.Type;
const pair = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]))
);
const keys = (query: Query, field: string) =>
    candidateKeys(query.where, field, Infinity)?.filter(
        (key): key is string => typeof key === "string" && key !== ""
    );

function lookup(query: Query) {
    const ids = keys(query, "id");
    if (ids) {
        // A key identifies a pair. Re-read the user's effective groups even
        // for an exact ID. The key is not proof of current membership.
        const users = new Set<string>();
        for (const id of ids) {
            const parsed = pair(id);
            if (parsed._tag === "Some" && JSON.stringify(parsed.value) === id) users.add(parsed.value[0]);
        }
        return { byUser: true, keys: [...users] };
    }
    const users = keys(query, "userId");
    if (users) return { byUser: true, keys: users };
    const groups = keys(query, "groupId");
    if (groups) return { byUser: false, keys: groups };
}

// The Admin API has no operation for scanning every user's memberships.
// Only advertise a physical read when the fragment supplies a useful key.
export function supportsMemberships({ from, where, page }: ObjectSubset) {
    if (page?.limit === 0) return true;
    if (!where) return false;
    const query = { where: rebindFilter(where, rowBinding, from.binding) };
    return ["id", "userId", "groupId"].some(
        (name) => candidateKeys(query.where, name, Infinity) !== undefined
    );
}

/** A user-to-group relation, including nested groups. Both directions
 * page under the connection's own permissions. A nested group itself
 * isn't a user. Count every candidate before filtering or deduplicating. */
export async function readMemberships(
    client: Client,
    query: Query,
    signal: AbortSignal,
    budget: number
): Promise<BackendSnapshot> {
    const selected = lookup(query);
    if (!selected)
        throw new BackendError({
            operation,
            kind: "NotImplemented",
            retryable: false,
            message: "Read memberships through a user or a group, or filter by ID.",
        });
    const { byUser, keys } = selected;
    const session = withRequestSignal(client, signal);
    const rows = new Map<string, { key: string; value: { id: string; userId: string; groupId: string } }>();
    let fetchedRows = 0;
    for (const subject of keys) {
        const pages = fromPagination<string, Page, Page["data"][number]>(
            async (pageSize, pageToken?: string) => {
                signal.throwIfAborted();
                const options = { transitive: true, pageSize, pageToken };
                return byUser
                    ? decodeResponse(
                          operation,
                          groups,
                          await GroupMemberships.list(session, subject, options)
                      )
                    : decodeResponse(operation, members, await GroupMembers.list(session, subject, options));
            },
            (p) => p.nextPageToken,
            (p) => {
                fetchedRows += p.data.length;
                return p.data;
            },
            100,
            budget + 1 - fetchedRows
        );
        for await (const member of pages) {
            if (fetchedRows > budget) return { rows: [], fetchedRows, complete: false };
            let userId: string, groupId: string;
            if ("groupId" in member) {
                userId = subject;
                groupId = member.groupId;
            } else {
                if (member.principalType !== "USER") continue;
                userId = member.principalId;
                groupId = subject;
            }
            const id = JSON.stringify([userId, groupId]);
            rows.set(id, { key: id, value: { id, userId, groupId } });
        }
    }
    signal.throwIfAborted();
    return {
        rows: [...rows.values()],
        fetchedRows,
        complete: true,
        fulfilledSubset: objectSubset("FoundryGroupMembership", { where: query.where }),
    };
}
