import { it } from "@effect/vitest";
import { readObjects, queryData } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { projectFields } from "@party-stack/ontology-spec";
import { compileQuery, queryBuilder, eq as same, related } from "@party-stack/ontology-spec/query";
import { eq, field, inArray } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { vi } from "vite-plus/test";
import { foundryAdminOntology, makeFoundryAdminBackend, projectFoundryUsers } from "./index.js";
import type { ConnectionEgress } from "@party-stack/connect";

const baseUrl = "https://foundry.example";
function account(...pages: unknown[]) {
    const fetch = vi.fn<ConnectionEgress["fetch"]>(() =>
        Effect.sync(() => {
            if (!pages.length) throw new Error("Unexpected directory read.");
            return Response.json(pages.shift());
        })
    );
    return { fetch, egress: { fetch, createWebSocket: () => Effect.die("Unexpected websocket.") } };
}
const publicGroup = { id: "a", name: "Blue" };
const group = { ...publicGroup, attributes: { secret: ["private"] }, organizations: ["hidden"] };
it.effect("Admin has independent pollable user and group roots and native keyed group reads", ({ expect }) =>
    Effect.gen(function* () {
        const { fetch, egress } = account({ data: { a: group } });
        const backend = yield* makeFoundryAdminBackend({ baseUrl, egress });
        expect(foundryAdminOntology.objectTypes.map((t) => t.name).sort()).toEqual([
            "FoundryGroup",
            "FoundryGroupMembership",
            "FoundryUser",
        ]);
        for (const name of ["FoundryGroup", "FoundryGroupMembership", "FoundryUser"]) {
            expect(backend.refresh?.(objectSubset(name))?.pollIntervalMs).toBe(60_000);
            expect(backend.watch?.(objectDocument(objectSubset(name)))).toBeUndefined();
        }
        const read = objectSubset("FoundryGroup", { where: inArray(field("id"), ["a", "missing"]) });
        const result = yield* readObjects(backend, read);
        expect(result.rows).toEqual([{ key: "a", value: publicGroup }]);
        expect(fetch).toHaveBeenCalledTimes(1);
        const request = new Request(fetch.mock.calls[0]![0]);
        expect(request.url).toBe(baseUrl + "/api/v2/admin/groups/getBatch");
        expect(yield* Effect.promise(() => request.json())).toEqual([
            { groupId: "a" },
            { groupId: "missing" },
        ]);
    })
);
it.effect("directory read budgets cover every group page", ({ expect }) =>
    Effect.gen(function* () {
        const { fetch, egress } = account(
            { data: [group], nextPageToken: "more" },
            { data: [{ id: "b", name: "Other" }] }
        );
        const backend = yield* makeFoundryAdminBackend({ baseUrl, egress, maxUnboundedRows: 1 });
        const failure = yield* Effect.flip(readObjects(backend, objectSubset("FoundryGroup")));
        expect(failure).toMatchObject({ kind: "NotImplemented", operation: "foundry.admin.read" });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(new URL(new Request(fetch.mock.calls[1]![0]).url).searchParams.get("pageToken")).toBe("more");
    })
);
it.effect(
    "user projections hide unselected fields and push a renamed key down to the directory",
    ({ expect }) =>
        Effect.gen(function* () {
            const { fetch, egress } = account({
                data: {
                    a: { id: "a", username: "alex", email: "private", attributes: { secret: ["private"] } },
                },
            });
            const users = projectFoundryUsers(
                "Member",
                projectFields({ uid: "id", handle: "username", avatar: "profilePicture" })
            );
            const { backend, ir } = yield* users.open({ baseUrl, egress });
            expect(ir.objectTypes.map((t) => t.name)).toEqual(["Member"]);
            expect(ir.linkTypes).toEqual([]);
            const result = yield* readObjects(
                backend,
                objectSubset("Member", { where: eq(field("uid"), "a") })
            );
            expect(result.rows).toEqual([
                {
                    key: "a",
                    value: {
                        uid: "a",
                        handle: "alex",
                        avatar: { id: expect.stringContaining("foundry-user-profile:") },
                    },
                },
            ]);
            expect(new Request(fetch.mock.calls[0]![0]).url).toBe(baseUrl + "/api/v2/admin/users/getBatch");
            const other = yield* Effect.flip(readObjects(backend, objectSubset("FoundryGroup")));
            expect(other.kind).toBeDefined();
            expect(fetch).toHaveBeenCalledTimes(1);
        })
);

const membership = "FoundryGroupMembership";
const q = queryBuilder<typeof foundryAdminOntology.Type>();
const memberships = compileQuery(
    {
        people: q
            .from({ u: "FoundryUser" })
            .where(({ u }) => same(u.id, "alice"))
            .select(({ u }) => ({
                id: u.id,
                groups: q.from({ m: related(u, "memberships") }).select(({ m }) => ({
                    id: m.groupId,
                    details: q.from({ g: related(m, "group") }).select(({ g }) => ({ name: g.name })),
                })),
            })),
    },
    { ir: foundryAdminOntology }
).document;

it.effect(
    "ordinary linked queries traverse user, effective memberships and group through keyed reads",
    ({ expect }) =>
        Effect.gen(function* () {
            const { egress, fetch } = account(
                { data: { alice: { id: "alice", username: "Alice" } } },
                { data: [{ groupId: "a" }] },
                { data: { a: group } }
            );
            const backend = yield* makeFoundryAdminBackend({ baseUrl, egress });
            const result = yield* queryData(backend, memberships);
            expect(result).toEqual({
                people: [{ id: "alice", groups: [{ id: "a", details: [{ name: "Blue" }] }] }],
            });
            const urls = fetch.mock.calls.map(([r]) => new URL(new Request(r).url));
            expect(urls.map((u) => u.pathname)).toEqual([
                "/api/v2/admin/users/getBatch",
                "/api/v2/admin/users/alice/groupMemberships",
                "/api/v2/admin/groups/getBatch",
            ]);
            expect(urls[1]!.searchParams.get("transitive")).toBe("true");
        })
);
it.effect(
    "the same effective membership is reachable in both directions and disappears on revocation",
    ({ expect }) =>
        Effect.gen(function* () {
            const member = { principalType: "USER", principalId: "alice" };
            const { egress, fetch } = account(
                { data: [{ principalType: "GROUP", principalId: "nested" }], nextPageToken: "more" },
                { data: [member, member] },
                { data: [{ groupId: "a" }] },
                { data: [{ groupId: "a" }, { groupId: "other" }] },
                { data: [] }
            );
            const backend = yield* makeFoundryAdminBackend({ baseUrl, egress });
            const byGroup = yield* readObjects(
                backend,
                objectSubset(membership, { where: eq(field("groupId"), "a") })
            );
            const byUser = yield* readObjects(
                backend,
                objectSubset(membership, { where: eq(field("userId"), "alice") })
            );
            expect(byGroup.rows).toEqual(byUser.rows);
            expect(byGroup.rows).toHaveLength(1);
            expect(byGroup.rows[0]?.value).toMatchObject({ groupId: "a", userId: "alice" });
            const key = String(byGroup.rows[0]!.key);
            const entry = compileQuery({
                matches: q
                    .from({ m: membership })
                    .where(({ m }) => same(m.id, key))
                    .select(({ m }) => ({ id: m.id, userId: m.userId, groupId: m.groupId })),
            }).document;
            // The provider returns every current group of this user. The planner
            // applies the original key filter before exposing the result.
            expect(yield* queryData(backend, entry)).toEqual({ matches: [byGroup.rows[0]!.value] });
            expect(yield* queryData(backend, entry)).toEqual({ matches: [] });
            expect(fetch).toHaveBeenCalledTimes(5);
            const second = new URL(new Request(fetch.mock.calls[1]![0]).url);
            expect(second.pathname).toEqual("/api/v2/admin/groups/a/groupMembers");
            expect(second.searchParams.get("pageToken")).toBe("more");
            expect(second.searchParams.get("transitive")).toBe("true");
        })
);
it.effect(
    "membership reads require a direction and count every row across pages and distinct users",
    ({ expect }) =>
        Effect.gen(function* () {
            const { egress, fetch } = account(
                { data: [{ groupId: "a" }] },
                { data: [{ groupId: "b" }] },
                { data: [{ groupId: 17 }] }
            );
            const backend = yield* makeFoundryAdminBackend({ baseUrl, egress, maxUnboundedRows: 1 });
            const fails = (query?: Parameters<typeof objectSubset>[1]) =>
                Effect.flip(readObjects(backend, objectSubset(membership, query)));
            expect(backend.supports?.(objectDocument(objectSubset(membership)))?.execute).toBe("unsupported");
            expect(
                backend.supports?.(
                    objectDocument(objectSubset(membership, { where: eq(field("groupId"), "a") }, "m"))
                )?.execute
            ).toBe("exact");
            expect((yield* fails()).kind).toBe("NotImplemented");
            expect(fetch).not.toHaveBeenCalled();
            expect((yield* fails({ where: inArray(field("userId"), ["alice", "bob"]) })).kind).toBe(
                "NotImplemented"
            );
            expect(fetch).toHaveBeenCalledTimes(2);
            expect((yield* fails({ where: eq(field("userId"), "alice") })).kind).toBe("InvalidResponse");
        })
);
