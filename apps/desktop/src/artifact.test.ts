import { expect, test } from "vite-plus/test";
import { digest, entryPoints, verify, type Manifest } from "./artifact";
import { article, plainText, reading, renderView, type Catalog } from "./surface";

const release: Manifest = {
    app: "documents",
    version: 2,
    accent: "violet",
    ...entryPoints.documents,
    views: { preview: article, reader: reading },
};
const pack = async (changes: Partial<Manifest> = {}) => {
    const blob = new Blob([JSON.stringify({ ...release, ...changes })]);
    return {
        blob,
        metadata: { app: "documents", version: 2, sha256: await digest(await blob.arrayBuffer()) },
    };
};

test("a single view can drive a plain text renderer or a tree of native nodes", async () => {
    const { blob, metadata } = await pack();
    const { views } = await verify(metadata, blob);
    const fields = { title: "Day one", body: "Ice on the lake" };
    expect(renderView(views.preview!, fields, plainText)).toEqual("Day one\n\nIce on the lake");
    expect(renderView(views.reader!, fields, plainText)).toEqual("Day one\n\n———\n\nIce on the lake");
    type Node = { id: string; kind: string; value?: string; children?: readonly Node[] };
    const catalog: Catalog<Node> = {
        text: (id, value, kind) => ({ id, kind, value }),
        stack: (id, children) => ({ id, kind: "column", children }),
        divider: (id) => ({ id, kind: "line" }),
    };
    expect(renderView(views.reader!, fields, catalog)).toEqual({
        id: "article",
        kind: "column",
        children: [
            { id: "title", kind: "heading", value: fields.title },
            { id: "line", kind: "line" },
            { id: "summary", kind: "paragraph", value: fields.body },
        ],
    });
});

test("checksum and release identity are verified before launching an entry point", async () => {
    const { blob, metadata } = await pack();
    await expect(verify(metadata, new Blob([blob, " "]))).rejects.toThrow("checksum");
    await expect(verify({ ...metadata, app: "music" }, blob)).rejects.toThrow("revision");
    await expect(verify({ ...metadata, version: 3 }, blob)).rejects.toThrow("revision");
});

test.each<Partial<Manifest>>([
    { main: "board" },
    { open: ["Track"] },
    { pins: ["issues"] },
    { pins: ["tracks", "documents"] },
    { pins: [] },
    { views: { preview: { root: "missing", elements: {} } } },
    {
        views: {
            reader: {
                root: "a",
                elements: { a: { type: "stack", children: ["b"] }, b: { type: "stack", children: ["a"] } },
            },
        },
    },
])("a valid checksum cannot override a renderer contract or an invalid view (%#)", async (changes) => {
    const { blob, metadata } = await pack(changes);
    await expect(verify(metadata, blob)).rejects.toThrow(/renderer|tree/);
});

test("preview budgets limit distinct nodes, even without a cycle", async () => {
    const tree = (count: number) => {
        const children = Array.from({ length: count }, (_, i) => "line" + i);
        return {
            root: "root",
            elements: {
                root: { type: "stack" as const, children },
                ...Object.fromEntries(children.map((name) => [name, { type: "divider" as const }])),
            },
        };
    };
    const permitted = await pack({ views: { reader: tree(31) } });
    await expect(verify(permitted.metadata, permitted.blob)).resolves.toMatchObject({ app: "documents" });
    const excessive = await pack({ views: { reader: tree(32) } });
    await expect(verify(excessive.metadata, excessive.blob)).rejects.toThrow("bounded");
});
