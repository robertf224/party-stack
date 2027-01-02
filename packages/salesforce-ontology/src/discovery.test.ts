import { readObjects } from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { makeSalesforceAdapter } from "./connect.js";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";

const open = (fetch: OpenedEgress["fetch"], names: string[] = ["Lead"]) =>
    makeSalesforceAdapter({
        instanceUrl: "https://org.example.my.salesforce.com",
        apiVersion: "65.0",
        context: { user: "agent" },
        maxConcurrentRequests: 2,
        egress: { check: Effect.void, fetch, webSocket: () => Effect.die("Unexpected socket") },
        select: { objectTypeNames: names, actionTypeNames: ["createLead"], functionNames: [] },
        crudActionTypes: [{ objectType: "Lead", operations: ["create"] }],
    });
const describe = (name: string, label = name) =>
    Response.json({
        name,
        label,
        labelPlural: name + "s",
        queryable: true,
        createable: true,
        updateable: true,
        deletable: true,
        fields: ["Id", "Name"].map((field) => ({
            name: field,
            label: field,
            type: field === "Id" ? "id" : "string",
            createable: field !== "Id",
            updateable: field !== "Id",
            nillable: false,
            defaultedOnCreate: false,
            autoNumber: false,
            calculated: false,
            picklistValues: [],
        })),
    });

test("one schema read shares describes across objects, links and CRUD, and a new read sees changes", async () => {
    const names = ["Lead", "Contact", "Account", "Task", "Folder"];
    const calls: string[] = [];
    let concurrent = 0,
        peak = 0,
        revision = 1;
    const source = await Effect.runPromise(
        open(
            (path) =>
                Effect.gen(function* () {
                    calls.push(path);
                    peak = Math.max(peak, ++concurrent);
                    yield* Effect.sleep(10);
                    concurrent--;
                    const name = path.split("/").at(-2)!;
                    return describe(name, name + revision);
                }),
            names
        )
    );
    const { meta, select } = source.definition;
    const ir = await Effect.runPromise(pull(meta, select));
    expect(ir.objectTypes).toHaveLength(names.length);
    expect(ir.actionTypes.map((a) => a.name)).toEqual(["createLead"]);
    expect(calls.sort()).toEqual(
        names.map((name) => "/services/data/v65.0/sobjects/" + name + "/describe").sort()
    );
    expect(peak).toBe(2);
    revision++;
    const next = await Effect.runPromise(pull(meta, select));
    expect(next.objectTypes.find((t) => t.name === "Lead")?.displayName).toBe("Lead2");
    expect(calls).toHaveLength(2 * names.length);
    const backend = await Effect.runPromise(source.backend(next));
    expect(backend.requestBudget).toBe(meta.requestBudget);
    expect(backend.requestBudget?.concurrency).toBe(2);
});

test.each([
    [401, "Unauthenticated"],
    [503, "Unavailable"],
] as const)("failed discovery (%d) cannot establish empty coverage", async (status, kind) => {
    const source = await Effect.runPromise(
        open(() =>
            Effect.sync(() =>
                Response.json(
                    [
                        {
                            errorCode: status === 401 ? "INVALID_SESSION_ID" : "SERVER_UNAVAILABLE",
                            message: "Failure",
                        },
                    ],
                    { status }
                )
            )
        )
    );
    const { meta } = source.definition;
    const result = await Effect.runPromise(Effect.result(readObjects(meta, objectSubset("ObjectType"))));
    expect(result).toMatchObject({ _tag: "Failure", failure: { kind } });
});

test.each(["ActionType", "Function"])(
    "a failed %s batch is not a reason to fan out or cache omissions",
    async (kind) => {
        const paths: string[] = [];
        const source = await Effect.runPromise(
            makeSalesforceAdapter({
                instanceUrl: "https://org.example.my.salesforce.com",
                apiVersion: "65.0",
                context: { user: "agent" },
                standardFunctionNames: ["one", "two"],
                standardActionTypeNames: ["one", "two"],
                flowActionTypeNames: [],
                egress: {
                    check: Effect.void,
                    webSocket: () => Effect.die("Unexpected socket"),
                    fetch: (path: string) =>
                        Effect.sync(() => {
                            paths.push(path);
                            return Response.json([{ errorCode: "REQUEST_LIMIT_EXCEEDED" }], { status: 429 });
                        }),
                },
            })
        );
        const result = await Effect.runPromise(
            Effect.result(readObjects(source.definition.meta, objectSubset(kind)))
        );
        expect(paths).toEqual(["/services/data/v65.0/composite/batch"]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "RateLimited" } });
    }
);
