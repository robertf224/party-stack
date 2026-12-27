import { expect, test } from "vite-plus/test";
import { articleView, digest, selectEntry, verify, type Package } from "./artifact";
import { article, plainText, reading, renderView, type Catalog } from "./surface";

const release: Package = {
    app: "documents",
    version: 2,
    accent: "violet",
    main: [{ runtime: "daybreak.library/1" }],
    open: ["Document"],
    pins: ["documents"],
    groups: ["writers"],
    views: { preview: [articleView(article)], reader: [articleView(reading)] },
};
const pack = async (changes: Partial<Package> = {}) => {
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

test.each<Partial<Package>>([
    { main: [{ runtime: "daybreak.board/1" }] },
    { open: ["Track"] },
    { pins: ["issues"] },
    { pins: ["tracks", "documents"] },
    { pins: [] },
    { views: { preview: [articleView({ root: "missing", elements: {} })] } },
    {
        views: {
            reader: [
                articleView({
                    root: "a",
                    elements: {
                        a: { type: "stack", children: ["b"] },
                        b: { type: "stack", children: ["a"] },
                    },
                }),
            ],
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
    const permitted = await pack({ views: { reader: [articleView(tree(31))] } });
    await expect(verify(permitted.metadata, permitted.blob)).resolves.toMatchObject({ app: "documents" });
    const excessive = await pack({ views: { reader: [articleView(tree(32))] } });
    await expect(verify(excessive.metadata, excessive.blob)).rejects.toThrow("bounded");
});

test("an entry chooses the first available renderer, without ignoring a broken supported entry", async () => {
    const fallback = articleView(reading);
    const ordered = [{ runtime: "ios/2", payload: "native" }, fallback];
    const { metadata, blob } = await pack({ views: { reader: ordered } });
    expect((await verify(metadata, blob)).views.reader).toEqual(reading);
    expect(selectEntry(ordered, { "ios/2": () => 1, "daybreak.article/1": () => 2 })).toBe(1);
    expect(() => selectEntry([{ runtime: "toString" }], {})).toThrow("compatible renderer");
    const bad = await pack({
        views: {
            reader: [{ runtime: fallback.runtime, payload: { root: "missing", elements: {} } }, fallback],
        },
    });
    await expect(verify(bad.metadata, bad.blob)).rejects.toThrow("tree");
    const future = await pack({ main: [{ runtime: "daybreak.library/2" }] });
    await expect(verify(future.metadata, future.blob)).rejects.toThrow("compatible renderer");
});

test("a group requires both the host grant and the publisher's own opt-in", async () => {
    const isolated = await pack({ groups: [] });
    await expect(verify(isolated.metadata, isolated.blob, "writers")).rejects.toThrow("Publisher");
    await expect(verify(isolated.metadata, isolated.blob)).resolves.toMatchObject({ groups: [] });
    const unknown = await pack({ groups: ["other"] });
    await expect(verify(unknown.metadata, unknown.blob, "other")).rejects.toThrow("renderer");
    const shared = await pack();
    await expect(verify(shared.metadata, shared.blob, "writers")).resolves.toMatchObject({
        app: "documents",
    });
});
