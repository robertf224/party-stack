import { it } from "@effect/vitest";
import { Type, schema as s } from "@party-stack/ontology-spec";
import { metaOntology } from "@party-stack/ontology-spec/meta";
import { Effect, Result } from "effect";
import { expect, test } from "vite-plus/test";
import * as Memory from "../memory/tables.js";
import { makeStorageModel } from "./model.js";
import { containsOntologyReference } from "./references.js";
import { withObjectSources } from "./sources.js";
import { makeOntologyStorage } from "./storage.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

test("source decoration follows nested schema paths and never mutates shared input handles", () => {
    const attachmentType = Type.attachment({});
    const property = (name: string, type: import("@party-stack/ontology-spec").TypeDef) => ({
        name,
        displayName: name,
        type,
    });
    const objectType = {
        name: "Issue",
        primaryKey: "id",
        displayName: "Issue",
        pluralDisplayName: "Issues",
        properties: [
            property("id", Type.string({})),
            property("first", attachmentType),
            property(
                "nested",
                Type.list({ elementType: Type.struct({ fields: [property("file", attachmentType)] }) })
            ),
        ],
    };
    const ir: OntologyIR = {
        types: [],
        linkTypes: [],
        actionTypes: [],
        functions: [],
        objectTypes: [objectType],
    };
    const handle = { id: "shared" };
    const original = { id: "issue-1", first: handle, nested: [{ file: handle }] };
    const row = withObjectSources({ ir, objectType, object: original });
    expect(row).toEqual({
        id: "issue-1",
        first: { id: "shared", source: { objectType: "Issue", primaryKey: "issue-1", property: "first" } },
        nested: [
            {
                file: {
                    id: "shared",
                    source: { objectType: "Issue", primaryKey: "issue-1", property: "nested" },
                },
            },
        ],
    });
    expect(original.first).toEqual({ id: "shared" });
    expect(original.nested[0]!.file).toBe(handle);
    expect(withObjectSources({ ir, objectType, object: { ...original, id: "issue-2" } }).first).toMatchObject(
        { source: { primaryKey: "issue-2" } }
    );
    expect(row.first).toMatchObject({ source: { primaryKey: "issue-1" } });
});

test("encrypted sources use entity keys, remain opaque, and omit private device metadata", () => {
    const objectType = {
        name: "Issue",
        primaryKey: "id",
        displayName: "Issue",
        pluralDisplayName: "Issues",
        properties: [
            { name: "secret", displayName: "Secret", type: Type.encrypted({ type: Type.string({}) }) },
        ],
    };
    const ir: OntologyIR = {
        types: [],
        linkTypes: [],
        actionTypes: [],
        functions: [],
        objectTypes: [objectType],
    };
    const cached = { ciphertext: "opaque", localCache: { ciphertext: "device" } };
    const row = withObjectSources({ ir, objectType, object: { secret: cached }, key: "issue" });
    expect(row).toEqual({
        secret: {
            ciphertext: "opaque",
            source: { objectType: "Issue", primaryKey: "issue", property: "secret" },
        },
    });
    expect(cached.localCache).toEqual({ ciphertext: "device" });
});

const action = metaOntology.objectTypes.find((type) => type.name === "ActionType")!;

test("detaches nested metadata without interpreting type descriptions as actual handles", () => {
    const row = {
        id: "edit",
        name: "edit",
        displayName: "Edit",
        parameters: [
            { name: "file", displayName: "File", type: Type.attachment({}) },
            { name: "text", displayName: "Text", type: Type.encrypted({ type: Type.string({}) }) },
        ],

        meta: { options: { labels: ["initial"] }, updated: new Date(0), optional: undefined },
    };
    const copy = withObjectSources({
        ir: metaOntology,
        objectType: action,
        object: row,
    }) as typeof row;
    expect(copy).toStrictEqual(row);
    copy.parameters[0]!.name = "other";
    copy.meta.options.labels.push("changed");
    copy.meta.updated.setTime(1);
    expect(row.parameters[0]!.name).toBe("file");
    expect(row.meta.options.labels).toEqual(["initial"]);
    expect(row.meta.updated.getTime()).toBe(0);
});

test("still assigns file sources and strips private encryption metadata on lookalike schemas", () => {
    const objectType = {
        ...action,
        properties: [
            { name: "name", displayName: "Name", type: Type.string({}) },
            { name: "files", displayName: "Files", type: Type.list({ elementType: Type.attachment({}) }) },
            { name: "secret", displayName: "Secret", type: Type.encrypted({ type: Type.string({}) }) },
        ],
    };
    const object = {
        name: "item",
        files: [{ id: "file" }],
        secret: { ciphertext: "cipher", privateMetadata: "private" },
    };
    const source = { objectType: "ActionType", primaryKey: "item" };
    for (const ir of [metaOntology, { ...metaOntology, objectTypes: [objectType] }]) {
        expect(withObjectSources({ ir, objectType, object })).toStrictEqual({
            name: "item",
            files: [{ id: "file", source: { ...source, property: "files" } }],
            secret: { ciphertext: "cipher", source: { ...source, property: "secret" } },
        });
    }
    expect(object.files[0]).not.toHaveProperty("source");
    expect(object.secret.privateMetadata).toBe("private");
});

it.effect("a shared ontology handle stores only its identity, even inside nested named types", () =>
    Effect.gen(function* () {
        const ir = s.ontology({
            types: { Target: s.union({ editor: s.ontologyReference(), label: s.string() }) },
            objectTypes: ({ reference }) => ({
                Page: s.objectType({
                    primaryKey: "id",
                    properties: {
                        id: s.integer(),
                        links: s.optional(
                            s.list(s.struct({ targets: s.map(s.result(reference("Target"), s.string())) }))
                        ),
                        metadata: s.unknown(),
                    },
                }),
            }),
        });
        const objectType = ir.objectTypes[0]!;
        const source = { objectType: "Page", primaryKey: 1, property: "links" };
        const identity = { ontology: "editor", id: "shared" };
        const original = { ...identity, source };
        const links = (value: unknown) => [
            {
                targets: {
                    target: Result.succeed({ kind: "editor", value }),
                    other: Result.fail("missing"),
                },
            },
        ];
        const model = yield* makeStorageModel({ namespace: "reference", ir });
        const storage = makeOntologyStorage(model, yield* Memory.make());
        const object = { id: 2, links: links(original), metadata: identity };
        yield* storage.put(model.objects.Page!, object);
        const stored = (yield* storage.get(model.objects.Page!, 2))!;
        expect(stored).toEqual({ ...object, links: links(identity) });
        expect(original.source.primaryKey).toBe(1);
        const read = withObjectSources({ ir, objectType, object: stored });
        expect(read).toEqual({
            ...object,
            links: links({ ...identity, source: { ...source, primaryKey: 2 } }),
        });
        const matches = (name: string, ref = original) =>
            containsOntologyReference(
                ir,
                objectType.properties.find((p) => p.name === name)!.type,
                stored[name],
                ref
            );
        expect(matches("links")).toBe(true);
        expect(matches("links", { ...original, ontology: "other" })).toBe(false);
        expect(matches("links", { ...original, id: "other" })).toBe(false);
        expect(matches("metadata")).toBe(false);
    })
);
