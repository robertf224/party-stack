import {
    webAppDocument,
    checkWebFiles,
    webDigest as digest,
    type FileReader,
} from "@party-stack/web-apps/release";
import { Schema } from "effect";
import { assetId } from "./catalog";
import { contentHashes, type CatalogFile } from "./parts";
import { ViewTree, renderView, plainText } from "./surface";
import type { Release } from "./model";

export const appIds = ["issues", "documents", "music", "guide"] as const;
export const AppId = Schema.Literals(appIds);
export type AppId = typeof AppId.Type;
export const appId = Schema.decodeUnknownSync(AppId);
const object = Schema.Literals(["Issue", "Document", "Track"]);
export type Resource = typeof object.Type;
export type Intent = { type: Resource; id: string };

// Entries are data. Only the shell knows which renderers it has. A missing
// runtime can be skipped. A broken payload for an installed runtime is an error.
const Entry = Schema.Struct({ runtime: Schema.NonEmptyString, payload: Schema.optionalKey(Schema.Unknown) });
export type Entry = typeof Entry.Type;
type Readers<A> = Readonly<Record<string, (data: unknown) => A>>;
export function selectEntry<A>(entries: readonly Entry[], readers: Readers<A>): A {
    for (const { runtime, payload } of entries) {
        if (Object.hasOwn(readers, runtime)) return readers[runtime]!(payload);
    }
    throw new Error("No compatible renderer is installed.");
}
const choices = Schema.Array(Entry);
const Package = Schema.Struct({
    app: AppId,
    version: Schema.Int,
    main: choices,
    open: Schema.Array(object),
    groups: Schema.Array(Schema.NonEmptyString),
    views: Schema.Struct({ preview: Schema.optionalKey(choices), reader: Schema.optionalKey(choices) }),
    pins: Schema.Array(Schema.Literals(["issues", "documents", "tracks"])),
    accent: Schema.Literals(["cobalt", "orange", "fern", "violet"]),
});
export type Package = typeof Package.Type;
const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(Package));
const WebPayload = Schema.Struct({
    files: Schema.Array(
        Schema.Struct({
            path: Schema.NonEmptyString,
            size: Schema.Int,
            sha256: Schema.NonEmptyString,
            chunks: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
        })
    ),
    contract: Schema.optionalKey(Schema.NonEmptyString),
});
type Start<T = { html: string }> =
    | { kind: "library" | "board" | "player" }
    | ({ kind: "web"; contract?: string } & T);
export type Manifest = Omit<Package, "views" | "main"> & {
    readonly main: Start;
    readonly views: { readonly preview?: ViewTree; readonly reader?: ViewTree };
};
// A renderer may be native to the shell, or a sandbox for an entire web app.
// Identifiers include the version of the *contract*, not a renderer build.
const renderers: Readers<Start<typeof WebPayload.Type>> = {
    "daybreak.board/1": () => ({ kind: "board" }),
    "daybreak.library/1": () => ({ kind: "library" }),
    "daybreak.player/1": () => ({ kind: "player" }),
    "web/3": (payload) => ({ kind: "web", ...Schema.decodeUnknownSync(WebPayload)(payload) }),
};
const views: Readers<ViewTree> = {
    "daybreak.article/1": (payload) => {
        const tree = Schema.decodeUnknownSync(ViewTree)(payload);
        renderView(tree, { title: "", body: "" }, plainText);
        return tree;
    },
};
export const articleView = (payload: ViewTree) =>
    ({ runtime: "daybreak.article/1", payload }) satisfies Entry;

// Local grants are independent of package contents. The directory is a
// trusted publisher in this example, the package itself grants nothing.
export const grants = {
    issues: { main: "board", open: ["Issue"], pins: ["issues", "documents"], groups: ["writers"] },
    documents: { main: "library", open: ["Document"], pins: ["documents"], groups: ["writers"] },
    music: { main: "player", open: ["Track"], pins: ["tracks"], groups: [] },
    guide: { main: "web", open: [], pins: [], groups: [] },
} as const satisfies Record<AppId, Pick<Package, "open" | "pins" | "groups"> & { main: Start["kind"] }>;

export { digest };
type Revision = Pick<Release, "app" | "version" | "sha256"> & Partial<Pick<Release, "assetIds">>;
export async function readPackage(release: Revision, bytes: Blob, group = "") {
    if (bytes.size > 262144) throw new Error("Package too large.");
    if ((await digest(await bytes.arrayBuffer())) !== release.sha256)
        throw new Error("Artifact checksum mismatch.");
    const artifact = decodePackage(await bytes.text());
    if (artifact.app !== release.app || artifact.version !== release.version)
        throw new Error("Unexpected application revision.");
    const allowed = grants[artifact.app];
    const main = selectEntry(artifact.main, renderers);
    const permits = (values: readonly string[], options: readonly string[]) =>
        values.every((value) => options.includes(value)) && new Set(values).size === values.length;
    if (
        allowed.main !== main.kind ||
        (main.kind === "web" &&
            main.contract &&
            (release.app !== "guide" ||
                release.version < 2 ||
                main.contract !== "daybreak-listening-journal")) ||
        !permits(artifact.open, allowed.open) ||
        !permits(artifact.groups, allowed.groups) ||
        !permits(artifact.pins, allowed.pins) ||
        artifact.pins.length !== allowed.pins.length
    )
        throw new Error("Package does not match its installed renderer.");
    if (group && !artifact.groups.includes(group))
        throw new Error("Publisher does not allow this app group.");
    if (Object.keys(artifact.views).length && main.kind !== "library")
        throw new Error("This renderer cannot export a document view.");
    if (main.kind === "web") {
        checkWebFiles(main.files);
        const keys = new Set(main.files.flatMap(contentHashes).map((hash) => assetId(artifact.app, hash)));
        if (
            !release.assetIds ||
            keys.size !== release.assetIds.length ||
            release.assetIds.some((id) => !keys.delete(id))
        )
            throw new Error("Unexpected release assets.");
    }
    const { preview, reader } = artifact.views;
    return {
        ...artifact,
        main,
        views: {
            ...(preview && { preview: selectEntry(preview, views) }),
            ...(reader && { reader: selectEntry(reader, views) }),
        },
    };
}

export async function verify(
    release: Revision,
    bytes: Blob,
    group = "",
    read?: FileReader<CatalogFile>
): Promise<Manifest> {
    const result = await readPackage(release, bytes, group);
    const { main } = result;
    if (main.kind !== "web") return { ...result, main };
    if (!read) throw new Error("App files unavailable.");
    const html = await webAppDocument(main.files, read);
    return { ...result, main: { kind: "web", html, ...(main.contract && { contract: main.contract }) } };
}
