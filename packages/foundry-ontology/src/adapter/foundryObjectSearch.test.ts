import { expect, test, vi } from "vite-plus/test";
import { searchFoundryObjects } from "./foundryObjectSearch.js";
import type { OntologyClient } from "@party-stack/foundry-client";

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("@osdk/foundry.ontologies", () => ({ OntologyObjectSets: { load: mocks.search } }));
const client = { baseUrl: "https://foundry.example/", ontologyRid: "ontology" } as OntologyClient;

test.each([{ data: null }, { data: [{}], nextPageToken: 123 }, {}])(
    "rejects malformed provider pages: %j",
    async (page) => {
        mocks.search.mockReset().mockResolvedValue(page);
        await expect(searchFoundryObjects(client, "Issue", ["id"], {})).rejects.toMatchObject({
            kind: "InvalidResponse",
            retryable: false,
        });
        expect(mocks.search).toHaveBeenCalledOnce();
    }
);

test("rejects repeated provider cursors without looping or returning partial rows", async () => {
    mocks.search.mockReset().mockResolvedValue({ data: [{ id: "one" }], nextPageToken: "same" });
    await expect(searchFoundryObjects(client, "Issue", ["id"], {})).rejects.toMatchObject({
        kind: "InvalidResponse",
        retryable: false,
    });
    expect(mocks.search).toHaveBeenCalledTimes(2);
});

test("classifies a provider row codec failure as an invalid response", async () => {
    mocks.search.mockReset().mockResolvedValue({ data: [{ id: "one" }] });
    await expect(
        searchFoundryObjects(client, "Issue", ["id"], {}, () => {
            throw new Error("bad timestamp");
        })
    ).rejects.toMatchObject({ kind: "InvalidResponse", retryable: false });
});

test("loads a filtered object set, or the base set without a filter", async () => {
    mocks.search.mockReset().mockResolvedValue({ data: [{ id: "one" }] });
    const where = { type: "eq", field: "status", value: "Open" } as const;
    await searchFoundryObjects(client, "Issue", ["id"], { where, orderBy: { fields: [{ field: "id" }] } });
    await searchFoundryObjects(client, "Issue", ["id"], {});
    expect(mocks.search.mock.calls.map((call) => call[2])).toEqual([
        {
            objectSet: { type: "filter", objectSet: { type: "base", objectType: "Issue" }, where },
            snapshot: true,
            excludeRid: true,
            select: ["id"],
            selectV2: [],
            pageSize: expect.any(Number),
            orderBy: { fields: [{ field: "id" }] },
        },
        {
            objectSet: { type: "base", objectType: "Issue" },
            snapshot: true,
            excludeRid: true,
            select: ["id"],
            selectV2: [],
            pageSize: expect.any(Number),
        },
    ]);
});
