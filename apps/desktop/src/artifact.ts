import { Schema } from "effect";
import { ViewTree, renderView, plainText } from "./surface";
import type { Release } from "./model";

export const appIds = ["issues", "documents", "music"] as const;
export const AppId = Schema.Literals(appIds);
export type AppId = typeof AppId.Type;
export const appId = Schema.decodeUnknownSync(AppId);
const view = Schema.Literals(["board", "library", "player"]);
const object = Schema.Literals(["Issue", "Document", "Track"]);
export type Resource = typeof object.Type;
export type Intent = { type: Resource; id: string };

// This example only loads data, never JavaScript from a downloaded attachment.
// A package can select views and fill slots using the shell's built-in renderers.
const Manifest = Schema.Struct({
    app: AppId,
    version: Schema.Int,
    main: view,
    open: Schema.Array(object),
    views: Schema.Struct({ preview: Schema.optionalKey(ViewTree), reader: Schema.optionalKey(ViewTree) }),
    pins: Schema.Array(Schema.Literals(["issues", "documents", "tracks"])),
    accent: Schema.Literals(["cobalt", "orange", "fern", "violet"]),
});
export type Manifest = typeof Manifest.Type;
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest));

// A built-in renderer has a known contract. A bundle chooses which views to
// export. It cannot register a different app's intent or add unrelated demand.
export const entryPoints = {
    issues: { main: "board", open: ["Issue"], pins: ["issues", "documents"] },
    documents: { main: "library", open: ["Document"], pins: ["documents"] },
    music: { main: "player", open: ["Track"], pins: ["tracks"] },
} as const satisfies Record<AppId, Pick<Manifest, "main" | "open" | "pins">>;

export async function digest(bytes: ArrayBuffer) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verify(release: Pick<Release, "app" | "version" | "sha256">, bytes: Blob) {
    if ((await digest(await bytes.arrayBuffer())) !== release.sha256)
        throw new Error("Artifact checksum mismatch.");
    const artifact = decodeManifest(await bytes.text());
    if (artifact.app !== release.app || artifact.version !== release.version)
        throw new Error("Unexpected application revision.");
    const allowed = entryPoints[artifact.app];
    const permits = (values: readonly string[], options: readonly string[]) =>
        values.every((value) => options.includes(value)) && new Set(values).size === values.length;
    if (
        allowed.main !== artifact.main ||
        !permits(artifact.open, allowed.open) ||
        !permits(artifact.pins, allowed.pins) ||
        artifact.pins.length !== allowed.pins.length
    )
        throw new Error("Package does not match its installed renderer.");
    for (const view of Object.values(artifact.views)) {
        if (artifact.main !== "library") throw new Error("This renderer cannot export a document view.");
        if (view) renderView(view, { title: "", body: "" }, plainText);
    }
    return artifact;
}
