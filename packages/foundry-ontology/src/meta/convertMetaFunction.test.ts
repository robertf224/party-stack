import { createOntologyClient } from "@party-stack/foundry-client";
import { createOntologyReplica } from "@party-stack/ontology";
import { describe, expect, it } from "vite-plus/test";
import { makeFoundryOntologyBackend } from "../adapter/makeFoundryOntologyBackend.js";
import { functionDocumentation } from "../streamDeclaration.js";
import { convertFoundryMetaFunction } from "./convertMetaFunction.js";
import type { QueryTypeV2 } from "@osdk/foundry.ontologies";

function queryType(parameters: QueryTypeV2["parameters"], output: QueryTypeV2["output"]): QueryTypeV2 {
    return {
        apiName: "googleMapsAutocompleteAddress",
        displayName: "googleMapsAutocompleteAddress",
        parameters,
        output,
        rid: "ri.function-registry.main.function.example",
        version: "1.0.0",
        typeReferences: {},
    };
}

describe("convertFoundryMetaFunction", () => {
    it("uploads a discovered mediaReference parameter as media and passes the reference to the query", async () => {
        const fn = convertFoundryMetaFunction({
            ...queryType(
                { photo: { dataType: { type: "mediaReference" }, required: true } },
                { type: "string" }
            ),
            apiName: "inspectPhoto",
        });
        const ir = { functions: [fn], types: [], objectTypes: [], linkTypes: [], actionTypes: [] };
        const media = {
            mimeType: "image/png",
            reference: {
                type: "mediaSetViewItem",
                mediaSetViewItem: { mediaSetRid: "set", mediaSetViewRid: "view", mediaItemRid: "item" },
            },
        };
        const requests: Request[] = [];
        const client = createOntologyClient({
            baseUrl: "https://foundry.example/",
            ontologyRid: "ontology",
            fetch: async (input, init) => {
                const request = new Request(input, init);
                requests.push(request);
                if (request.method === "PUT") return Response.json(media);
                if (new URL(request.url).pathname.endsWith("/upload")) return Response.json({ rid: "file" });
                return Response.json({ value: "ok" });
            },
        });
        const live = await createOntologyReplica({
            ir,
            backend: makeFoundryOntologyBackend({ client, ir, watch: false }),
        });
        try {
            const photo = new Blob(["png"], { type: "image/png" });
            expect(await live.functions.inspectPhoto!({ photo })).toBe("ok");
            expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
                "/api/v2/mediasets/media/upload",
                "/api/v2/ontologies/ontology/queries/inspectPhoto/execute",
            ]);
            expect(await requests[0]!.text()).toBe("png");
            expect(await requests[1]!.json()).toEqual({ parameters: { photo: media } });
        } finally {
            await live.cleanup();
        }
    });

    it("collapses nullable optional parameters without double wrapping", () => {
        const result = convertFoundryMetaFunction(
            queryType(
                {
                    apiKey: {
                        dataType: {
                            type: "union",
                            unionTypes: [{ type: "string" }, { type: "null" }],
                        },
                        required: false,
                    },
                    countries: {
                        dataType: {
                            type: "union",
                            unionTypes: [{ type: "array", subType: { type: "string" } }, { type: "null" }],
                        },
                        required: false,
                    },
                },
                { type: "void" }
            )
        );

        expect(result.parameters.map(({ type }) => type)).toEqual([
            {
                kind: "optional",
                value: { type: { kind: "string", value: {} } },
            },
            {
                kind: "optional",
                value: {
                    type: {
                        kind: "list",
                        value: { elementType: { kind: "string", value: {} } },
                    },
                },
            },
        ]);
    });

    it("collapses nullable struct fields recursively", () => {
        const result = convertFoundryMetaFunction(
            queryType(
                {},
                {
                    type: "struct",
                    fields: [
                        {
                            name: "address",
                            fieldType: {
                                type: "union",
                                unionTypes: [
                                    {
                                        type: "struct",
                                        fields: [
                                            {
                                                name: "address2",
                                                fieldType: {
                                                    type: "union",
                                                    unionTypes: [{ type: "string" }, { type: "null" }],
                                                },
                                            },
                                        ],
                                    },
                                    { type: "null" },
                                ],
                            },
                        },
                    ],
                }
            )
        );

        expect(result.returnType).toEqual({
            kind: "struct",
            value: {
                fields: [
                    {
                        name: "address",
                        displayName: "address",
                        type: {
                            kind: "optional",
                            value: {
                                type: {
                                    kind: "struct",
                                    value: {
                                        fields: [
                                            {
                                                name: "address2",
                                                displayName: "address2",
                                                type: {
                                                    kind: "optional",
                                                    value: {
                                                        type: {
                                                            kind: "string",
                                                            value: {},
                                                        },
                                                    },
                                                },
                                            },
                                        ],
                                    },
                                },
                            },
                        },
                    },
                ],
            },
        });
    });

    it("preserves unions with multiple non-null variants", () => {
        const result = convertFoundryMetaFunction(
            queryType(
                {},
                {
                    type: "union",
                    unionTypes: [{ type: "string" }, { type: "integer" }],
                }
            )
        );

        expect(result.returnType).toEqual({
            kind: "union",
            value: {
                variants: [
                    { name: "variant1", type: { kind: "string", value: {} } },
                    { name: "variant2", type: { kind: "integer", value: {} } },
                ],
            },
        });
    });
});

it("keeps normal list results and unwraps just the outer list on a stream declaration", () => {
    const query = queryType({}, { type: "array", subType: { type: "array", subType: { type: "string" } } });
    const expected = { kind: "list", value: { elementType: { kind: "string", value: {} } } };
    expect(convertFoundryMetaFunction(query).returnType).toEqual({
        kind: "list",
        value: { elementType: expected },
    });
    expect(convertFoundryMetaFunction(query, true).returnType).toEqual({
        kind: "stream",
        value: { elementType: expected },
    });
});

it.each([undefined, "Example."])(
    "recovers a version-specific stream from the ordinary pull metadata (%s)",
    (description) => {
        const query = queryType({}, { type: "array", subType: { type: "string" } });
        const result = convertFoundryMetaFunction({
            ...query,
            description: functionDocumentation(description, true),
        });
        expect(result.returnType).toEqual({
            kind: "stream",
            value: { elementType: { kind: "string", value: {} } },
        });
        expect(result.description).toBe(description);
        expect(convertFoundryMetaFunction({ ...query, version: "1.0.1", description }).returnType.kind).toBe(
            "list"
        );
    }
);

it("does not infer streaming from examples, partial tags or non-list outputs", () => {
    const example = "For streaming use @partyStack stream";
    const query = queryType({}, { type: "array", subType: { type: "string" } });
    for (const description of [example, "@partyStack stream please", "@partyStack stream\nExample."]) {
        expect(convertFoundryMetaFunction({ ...query, description })).toMatchObject({
            description,
            returnType: { kind: "list" },
        });
    }
    expect(
        convertFoundryMetaFunction({
            ...query,
            description: "@partyStack stream",
            output: { type: "string" },
        }).returnType.kind
    ).toBe("string");
    expect(() => functionDocumentation("Title\n@partyStack stream", false)).toThrow(/Reserved/);
});
