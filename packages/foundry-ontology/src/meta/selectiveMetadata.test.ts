import { ObjectTypesV2, OntologiesV2, OntologyValueTypes } from "@osdk/foundry.ontologies";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset, resolveSubsetSnapshot } from "@party-stack/ontology-backend/subset";
import metaOntology from "@party-stack/ontology-spec/meta";
import { and, eq, field, inArray, like, or } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { makeFoundryMetadataBackend } from "./backend.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { Filter, Query } from "@party-stack/ontology-storage";

vi.mock("@osdk/foundry.ontologies", async (importOriginal) => {
    const original = await importOriginal<typeof import("@osdk/foundry.ontologies")>();
    return {
        ...original,
        OntologiesV2: { ...original.OntologiesV2, getFullMetadata: vi.fn() },
        ObjectTypesV2: {
            ...original.ObjectTypesV2,
            getByRidBatch: vi.fn(),
            getFullMetadataBatch: vi.fn(),
            list: vi.fn(),
            listOutgoingLinkTypes: vi.fn(),
            getOutgoingLinkTypesByObjectTypeRidBatch: vi.fn(),
        },
        OntologyValueTypes: { ...original.OntologyValueTypes, get: vi.fn(), list: vi.fn() },
    };
});

const client: OntologyClient = {
    baseUrl: "https://foundry.example.com",
    ontologyRid: "ontology",
    tokenProvider: async () => "token",
    fetch: globalThis.fetch,
};
const objectType = (name: string, displayName = name) => ({
    apiName: name,
    rid: `rid-${name}`,
    displayName,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    titleProperty: "id",
    properties: {},
    icon: { type: "blueprint" as const, name: "cube", color: "#000000" },
    aliases: [],
    datasources: [],
    status: "ACTIVE" as const,
});
const objectMetadata = (name: string, displayName = name, linkTypes: unknown[] = []) => ({
    objectType: objectType(name, displayName),
    linkTypes: linkTypes as never[],
    implementsInterfaces: [],
    implementsInterfaces2: {},
    sharedPropertyTypeMapping: {},
});
const valueType = (name: string) => ({
    apiName: name,
    rid: `rid-${name}`,
    displayName: name,
    fieldType: { type: "string" as const },
    constraints: [],
    version: "1",
});
const side = (name: string, other: string, rid = "link", foreignKey?: string) => ({
    apiName: name,
    displayName: name,
    objectTypeApiName: other,
    linkTypeRid: rid,
    cardinality: "ONE" as const,
    status: "ACTIVE" as const,
    foreignKeyPropertyApiName: foreignKey,
});

function load(objectTypeName: string, query: Query = {}) {
    const requested = objectSubset(objectTypeName, query);
    return Effect.runPromise(
        Effect.gen(function* () {
            const raw = yield* readObjects(makeFoundryMetadataBackend({ client }), requested);
            const resolved = yield* resolveSubsetSnapshot(metaOntology, requested, raw);
            return { ...resolved, raw, requested };
        })
    );
}

beforeEach(() => vi.resetAllMocks());

describe("native selective Foundry metadata", () => {
    it("batches exact names without claiming the entire collection is complete", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({
            data: [objectMetadata("A"), objectMetadata("B")],
        });
        const result = await load("ObjectType", { where: inArray(field("name"), ["A", "A", "B"]) });
        expect(result.snapshot.rows.map(({ key }) => key)).toEqual(["A", "B"]);
        expect(result.raw.fulfilledSubset?.where).toBeDefined();
        expect(result.fulfilled.query?.where).toEqual(inArray(field("name"), ["A", "A", "B"]));
        expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            "ontology",
            { requests: [{ objectType: "A" }, { objectType: "B" }], includeLinkTypes: false },
            { preview: true }
        );
        expect(ObjectTypesV2.list).not.toHaveBeenCalled();
        expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
    });

    it("splits exact RID batches at 100 and preserves RID versus name identity", async () => {
        vi.mocked(ObjectTypesV2.getByRidBatch).mockImplementation(async (_client, _ontology, body) => ({
            data: body.requests.map(({ objectTypeRid }) => objectType(objectTypeRid.slice(4))),
        }));
        const ids = Array.from({ length: 205 }, (_, index) => `rid-Type${index}`);
        const result = await load("ObjectType", { where: inArray(field("id"), [...ids, ids[0]!]) });
        expect(result.snapshot.rows).toHaveLength(205);
        expect(result.snapshot.rows[0]).toMatchObject({ key: "Type0", value: { id: "rid-Type0" } });
        expect(
            vi.mocked(ObjectTypesV2.getByRidBatch).mock.calls.map((call) => call[2].requests.length)
        ).toEqual([100, 100, 5]);
        expect(ObjectTypesV2.getFullMetadataBatch).not.toHaveBeenCalled();
        expect(ObjectTypesV2.list).not.toHaveBeenCalled();
        expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
    });

    it("keeps residual predicates, full ordering and limit after bounded acquisition", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({
            data: [
                objectMetadata("A", "Keep A"),
                objectMetadata("B", "Other"),
                objectMetadata("C", "Keep C"),
            ],
        });
        const result = await load("ObjectType", {
            where: and(inArray(field("name"), ["A", "B", "C"]), like(field("displayName"), "Keep%")),
            orderBy: [{ field: field("name"), direction: "desc" }],
            limit: 1,
        });
        expect(result.raw.fetchedRows).toBe(3);
        expect(result.snapshot.rows.map(({ key }) => key)).toEqual(["C"]);
        expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledWith(
            expect.anything(),
            "ontology",
            { requests: ["A", "B", "C"].map((objectType) => ({ objectType })), includeLinkTypes: false },
            { preview: true }
        );
        expect(ObjectTypesV2.list).not.toHaveBeenCalled();
    });

    it("does not partially push an unsupported OR and paginates the safe fallback", async () => {
        vi.mocked(ObjectTypesV2.list)
            .mockResolvedValueOnce({ data: [objectType("A")], nextPageToken: "next" })
            .mockResolvedValueOnce({ data: [objectType("B"), objectType("C")] });
        const result = await load("ObjectType", {
            where: or(eq(field("name"), "A"), like(field("name"), "B%")),
        });
        expect(result.snapshot.rows.map(({ key }) => key)).toEqual(["A", "B"]);
        expect(ObjectTypesV2.list).toHaveBeenNthCalledWith(1, expect.anything(), "ontology", {
            pageSize: 100,
            pageToken: undefined,
        });
        expect(ObjectTypesV2.list).toHaveBeenNthCalledWith(2, expect.anything(), "ontology", {
            pageSize: 100,
            pageToken: "next",
        });
        expect(ObjectTypesV2.getFullMetadataBatch).not.toHaveBeenCalled();
        expect(ObjectTypesV2.getByRidBatch).not.toHaveBeenCalled();
        expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
    });

    it.each(["ObjectType", "ValueType", "LinkType"])(
        "performs no provider IO for an empty %s selection and certifies only that selection",
        async (type) => {
            const path = type === "LinkType" ? field("source", "objectType") : field("name");
            const result = await load(type, { where: inArray(path, []) });
            expect(result.snapshot.rows).toEqual([]);
            expect(result.raw.fulfilledSubset).toEqual(result.requested);
            expect(ObjectTypesV2.getFullMetadataBatch).not.toHaveBeenCalled();
            expect(ObjectTypesV2.list).not.toHaveBeenCalled();
            expect(ObjectTypesV2.listOutgoingLinkTypes).not.toHaveBeenCalled();
            expect(OntologyValueTypes.get).not.toHaveBeenCalled();
            expect(OntologyValueTypes.list).not.toHaveBeenCalled();
            expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
        }
    );

    it.each(["source", "target", "or", "and"])(
        "resolves both physical sides of a %s endpoint query without an ontology scan",
        async (kind) => {
            vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockImplementation(
                async (_client, _ontology, body) => ({
                    data: body.requests.map(({ objectType }) =>
                        objectMetadata(
                            objectType,
                            objectType,
                            !body.includeLinkTypes
                                ? []
                                : objectType === "Post"
                                  ? [side("author", "Author", "link", "authorId")]
                                  : [{ ...side("posts", "Post"), cardinality: "MANY" }]
                        )
                    ),
                })
            );
            vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mockImplementation(
                async (_client, _ontology, body) => ({
                    data: Object.fromEntries(
                        body.requests.map(({ objectTypeRid }) => [
                            objectTypeRid,
                            objectTypeRid === "rid-Author"
                                ? [{ ...side("posts", "Post"), cardinality: "MANY" }]
                                : [side("author", "Author", "link", "authorId")],
                        ])
                    ),
                })
            );
            const source = eq(field("source", "objectType"), "Post");
            const target = eq(field("target", "objectType"), "Author");
            const where =
                kind === "source"
                    ? source
                    : kind === "target"
                      ? target
                      : kind === "or"
                        ? or(source, target)
                        : and(source, target);
            const result = await load("LinkType", { where });
            expect(result.snapshot.rows).toEqual([
                expect.objectContaining({
                    value: expect.objectContaining({
                        id: "link",
                        source: expect.objectContaining({ objectType: "Post", name: "posts" }),
                        target: expect.objectContaining({ objectType: "Author", name: "author" }),
                        foreignKey: "authorId",
                        cardinality: "many",
                    }),
                }),
            ]);
            expect(result.raw.fulfilledSubset?.where).toBeDefined();
            // The selected endpoints with their sides, then the unselected neighbor's RID.
            expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledTimes(kind === "or" ? 1 : 2);
            expect(ObjectTypesV2.listOutgoingLinkTypes).not.toHaveBeenCalled();
            const inverseCalls = vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mock.calls;
            expect(
                inverseCalls.map(([, ontology, body, settings]) => ({ ontology, body, settings }))
            ).toEqual(
                kind === "or"
                    ? []
                    : [
                          {
                              ontology: "ontology",
                              body: {
                                  requests: [
                                      { objectTypeRid: kind === "target" ? "rid-Post" : "rid-Author" },
                                  ],
                                  filterLinkTypeRids: ["link"],
                              },
                              settings: { preview: true },
                          },
                      ]
            );
            expect(ObjectTypesV2.list).not.toHaveBeenCalled();
            expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
        }
    );

    const sourceBound = inArray(field("source", "objectType"), ["Post", "Author"]);
    const targetBound = inArray(field("target", "objectType"), ["Author", "Post"]);
    it.each([
        ["both", and(sourceBound, targetBound), ["by"], 0],
        ["one", sourceBound, ["about", "by"], 1],
        ["either", or(sourceBound, targetBound), ["about", "by"], 1],
        ["different", and(sourceBound, eq(field("target", "objectType"), "Topic")), ["about"], 1],
        ["incomplete", and(sourceBound, targetBound), ["by"], 1],
    ] as const)(
        "skips unrelated inverses only when both endpoints have the same complete selection (%s)",
        async (scope, where, expected, inverseCalls) => {
            const post = objectMetadata("Post", "Post", [
                side("author", "Author", "by", "authorId"),
                side("topic", "Topic", "about", "topicId"),
            ]);
            const posts = (rid: string) => ({ ...side("posts", "Post", rid), cardinality: "MANY" as const });
            const author = objectMetadata("Author", "Author", [posts("by")]);
            vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockImplementation(
                async (_client, _ontology, body) => ({
                    data: body.includeLinkTypes
                        ? scope === "incomplete"
                            ? [post]
                            : [post, author]
                        : body.requests.map(({ objectType }) => objectMetadata(objectType)),
                })
            );
            vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mockImplementation(
                async (_client, _ontology, body) => ({
                    data: Object.fromEntries(
                        body.requests.map(({ objectTypeRid }) => [
                            objectTypeRid,
                            [posts(objectTypeRid === "rid-Author" ? "by" : "about")],
                        ])
                    ),
                })
            );
            const { snapshot } = await load("LinkType", { where });
            expect(snapshot.rows.map(({ key }) => key)).toEqual(expect.arrayContaining([...expected]));
            expect(snapshot.rows).toHaveLength(expected.length);
            expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledTimes(1 + inverseCalls);
            expect(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).toHaveBeenCalledTimes(
                inverseCalls
            );
        }
    );

    it("deduplicates an endpoint union and batches neighbor and inverse lookups at 100", async () => {
        const names = Array.from({ length: 205 }, (_, index) => `Neighbor${index}`);
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockImplementation(
            async (_client, _ontology, body) => ({
                data: body.requests.map(({ objectType }) =>
                    objectMetadata(
                        objectType,
                        objectType,
                        body.includeLinkTypes
                            ? names.map((name) => side(name, name, `link-${name}`, `fk-${name}`))
                            : []
                    )
                ),
            })
        );
        vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mockImplementation(
            async (_client, _ontology, body) => ({
                data: Object.fromEntries(
                    body.requests.map(({ objectTypeRid }) => [
                        objectTypeRid,
                        [{ ...side("posts", "Post", `link-${objectTypeRid.slice(4)}`), cardinality: "MANY" }],
                    ])
                ),
            })
        );
        const result = await load("LinkType", {
            where: or(eq(field("source", "objectType"), "Post"), eq(field("target", "objectType"), "Post")),
        });
        expect(result.snapshot.rows).toHaveLength(205);
        expect(ObjectTypesV2.listOutgoingLinkTypes).not.toHaveBeenCalled();
        expect(
            vi.mocked(ObjectTypesV2.getFullMetadataBatch).mock.calls.map((call) => call[2].requests.length)
        ).toEqual([1, 100, 100, 5]);
        expect(
            vi
                .mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch)
                .mock.calls.map((call) => call[2].requests.length)
        ).toEqual([100, 100, 5]);
    });

    it("omits links with an inaccessible opposite endpoint", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockImplementation(
            async (_client, _ontology, body) => ({
                data: body.includeLinkTypes
                    ? [objectMetadata("Post", "Post", [side("author", "Author", "link", "authorId")])]
                    : [],
            })
        );
        expect(
            (await load("LinkType", { where: eq(field("source", "objectType"), "Post") })).snapshot.rows
        ).toEqual([]);
        expect(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).not.toHaveBeenCalled();
    });

    it("normalizes self links once without resolving their own endpoint again", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({
            data: [
                objectMetadata("Employee", "Employee", [
                    side("manager", "Employee", "self", "managerId"),
                    { ...side("reports", "Employee", "self"), cardinality: "MANY" },
                ]),
            ],
        });
        const result = await load("LinkType", { where: eq(field("source", "objectType"), "Employee") });
        expect(result.snapshot.rows).toHaveLength(1);
        expect(result.snapshot.rows[0]?.value).toMatchObject({
            source: { name: "reports" },
            target: { name: "manager" },
            cardinality: "many",
        });
        expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledOnce();
        expect(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).not.toHaveBeenCalled();
    });

    it("loads exact value names independently and lists unbounded value types", async () => {
        vi.mocked(OntologyValueTypes.get).mockImplementation(async (_client, _ontology, name) =>
            valueType(name)
        );
        expect(
            (
                await load("ValueType", { where: inArray(field("name"), ["Email", "Email", "Phone"]) })
            ).snapshot.rows.map(({ key }) => key)
        ).toEqual(["Email", "Phone"]);
        expect(OntologyValueTypes.get).toHaveBeenCalledTimes(2);
        expect(OntologyValueTypes.list).not.toHaveBeenCalled();
        vi.mocked(OntologyValueTypes.list).mockResolvedValue({
            data: [valueType("Email"), valueType("Phone")],
        });
        expect((await load("ValueType")).snapshot.rows.map(({ key }) => key)).toEqual(["Email", "Phone"]);
        expect(OntologyValueTypes.list).toHaveBeenCalledExactlyOnceWith(expect.anything(), "ontology", {
            preview: true,
        });
        expect(OntologiesV2.getFullMetadata).not.toHaveBeenCalled();
    });

    it.each(["ValueType", "LinkType"])("treats only a missing %s endpoint as absence", async (type) => {
        vi.mocked(OntologyValueTypes.get).mockRejectedValue({ statusCode: 404 });
        // The batch omits an object type that does not exist or is not readable.
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({ data: [] });
        const path = type === "ValueType" ? field("name") : field("target", "objectType");
        expect((await load(type, { where: eq(path, "Missing") })).snapshot.rows).toEqual([]);
        expect(OntologyValueTypes.list).not.toHaveBeenCalled();
        expect(ObjectTypesV2.list).not.toHaveBeenCalled();
    });

    it("fails a request-level link batch 404 instead of certifying no links", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockRejectedValue({ statusCode: 404 });
        const result = await Effect.runPromise(
            Effect.result(
                readObjects(
                    makeFoundryMetadataBackend({ client }),
                    objectSubset("LinkType", { where: eq(field("source", "objectType"), "Post") })
                )
            )
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "NotFound", retryable: false } });
    });

    it("loads every link type with one outgoing batch per 100 object types", async () => {
        const names = Array.from({ length: 205 }, (_, index) => `Type${index}`);
        vi.mocked(ObjectTypesV2.list)
            .mockResolvedValueOnce({
                data: names.slice(0, 100).map((name) => objectType(name)),
                nextPageToken: "a",
            })
            .mockResolvedValueOnce({
                data: names.slice(100, 200).map((name) => objectType(name)),
                nextPageToken: "b",
            })
            .mockResolvedValueOnce({ data: names.slice(200).map((name) => objectType(name)) });
        // Each type links to the next one: Type0 -> Type1 -> ... -> Type204.
        vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mockImplementation(
            async (_client, _ontology, body) => ({
                data: Object.fromEntries(
                    body.requests.map(({ objectTypeRid }) => {
                        const index = Number(objectTypeRid.slice("rid-Type".length));
                        return [
                            objectTypeRid,
                            [
                                ...(index < 204
                                    ? [
                                          side(
                                              `next${index}`,
                                              `Type${index + 1}`,
                                              `link-${index}`,
                                              `fk-${index}`
                                          ),
                                      ]
                                    : []),
                                ...(index > 0
                                    ? [
                                          {
                                              ...side(
                                                  `previous${index - 1}`,
                                                  `Type${index - 1}`,
                                                  `link-${index - 1}`
                                              ),
                                              cardinality: "MANY" as const,
                                          },
                                      ]
                                    : []),
                            ],
                        ];
                    })
                ),
            })
        );
        const result = await load("LinkType");
        expect(result.snapshot.rows).toHaveLength(204);
        const calls = vi.mocked(ObjectTypesV2.getOutgoingLinkTypesByObjectTypeRidBatch).mock.calls;
        expect(calls.map((call) => call[2].requests.length)).toEqual([100, 100, 5]);
        // No link type filter: every outgoing link type of each object type.
        expect(calls.every((call) => !("filterLinkTypeRids" in call[2]))).toBe(true);
        expect(ObjectTypesV2.listOutgoingLinkTypes).not.toHaveBeenCalled();
        expect(ObjectTypesV2.getFullMetadataBatch).not.toHaveBeenCalled();
    });

    it("reacquires provider metadata for a later load on the same backend", async () => {
        const backend = makeFoundryMetadataBackend({ client });
        const requested = objectSubset("LinkType", { where: eq(field("source", "objectType"), "Employee") });
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({
            data: [
                objectMetadata("Employee", "Employee", [
                    side("manager", "Employee", "self", "managerId"),
                    { ...side("reports", "Employee", "self"), cardinality: "MANY" },
                ]),
            ],
        });
        expect((await Effect.runPromise(readObjects(backend, requested))).rows).toHaveLength(1);
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockResolvedValue({
            data: [objectMetadata("Employee")],
        });
        expect((await Effect.runPromise(readObjects(backend, requested))).rows).toEqual([]);
        expect(ObjectTypesV2.getFullMetadataBatch).toHaveBeenCalledTimes(2);
    });

    it.each([
        [401, "Unauthenticated", false],
        [500, "Unavailable", true],
    ] as const)("preserves direct lookup HTTP %s failures", async (statusCode, kind, retryable) => {
        vi.mocked(OntologyValueTypes.get).mockRejectedValue({ statusCode });
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockRejectedValue({ statusCode });
        for (const [type, where] of [
            ["ValueType", eq(field("name"), "Email")],
            ["LinkType", eq(field("source", "objectType"), "Post")],
        ] satisfies [string, Filter][]) {
            const result = await Effect.runPromise(
                Effect.result(
                    readObjects(makeFoundryMetadataBackend({ client }), objectSubset(type, { where }))
                )
            );
            expect(result).toMatchObject({ _tag: "Failure", failure: { kind, retryable } });
        }
    });

    it("does not turn a request-level batch 404 into an empty successful collection", async () => {
        vi.mocked(ObjectTypesV2.getFullMetadataBatch).mockRejectedValue({ statusCode: 404 });
        const result = await Effect.runPromise(
            Effect.result(
                readObjects(
                    makeFoundryMetadataBackend({ client }),
                    objectSubset("ObjectType", { where: eq(field("name"), "Missing") })
                )
            )
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "NotFound", retryable: false } });
    });
});
