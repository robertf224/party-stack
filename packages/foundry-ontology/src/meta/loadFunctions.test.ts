import { QueryTypes } from "@osdk/foundry.ontologies";
import { expect, test, vi } from "vite-plus/test";
import { getFunctionTypes } from "./loadFunctions.js";
import type { OntologyClient } from "@party-stack/foundry-client";

vi.mock("@osdk/foundry.ontologies", () => ({ QueryTypes: { get: vi.fn() } }));
const client = { ontologyRid: "ontology" } as OntologyClient;

test("a function Foundry does not know finds nothing", async () => {
    vi.mocked(QueryTypes.get).mockImplementation(async (_client, _ontology, name) => {
        if (name === "missing") throw { statusCode: 404, errorName: "QueryNotFound" };
        return { apiName: name } as never;
    });
    expect(await getFunctionTypes({ client }, ["present", "missing"])).toEqual([{ apiName: "present" }]);
});

test("other failures still fail", async () => {
    vi.mocked(QueryTypes.get).mockRejectedValue({ statusCode: 404, errorName: "OntologyNotFound" });
    await expect(getFunctionTypes({ client }, ["present"])).rejects.toMatchObject({
        errorName: "OntologyNotFound",
    });
});
