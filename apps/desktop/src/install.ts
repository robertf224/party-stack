import { verify } from "./artifact";
import { assetId } from "./catalog";
import { assetsById, type Catalog, type Release } from "./model";
import { contentHashes, type CatalogFile } from "./parts";
import type { OntologyReplica } from "@party-stack/ontology";

export function packageFiles(
    view: OntologyReplica<Catalog>,
    app: string,
    local = false,
    signal?: AbortSignal
) {
    return async (file: CatalogFile) => {
        const ids = contentHashes(file).map((hash) => assetId(app, hash));
        const assets = await view.query(assetsById, {
            inputs: { ids: [...new Set(ids)] },
            readFrom: local ? "local" : "committed",
            signal,
        });
        const content = new Map(assets.map((row) => [row.id, row.content]));
        const pieces = new Map<string, Blob>();
        let size = 0;
        const sequence: Blob[] = [];
        for (const id of ids) {
            const handle = content.get(id);
            if (!handle) throw new Error("Missing app file " + file.path + ".");
            const blob = pieces.get(id) ?? (await view.attachments.blob(handle, { signal }));
            pieces.set(id, blob);
            size += blob.size;
            if (size > file.size) throw new Error("Invalid asset size.");
            sequence.push(blob);
        }
        return sequence.length === 1 ? sequence[0]! : new Blob(sequence);
    };
}

export async function loadPackage(
    view: OntologyReplica<Catalog>,
    release: Release,
    options: { local?: boolean; group?: string; signal?: AbortSignal } = {}
) {
    const { signal, group, local } = options;
    return verify(
        release,
        await view.attachments.blob(release.artifact, { signal }),
        group,
        packageFiles(view, release.app, local, signal)
    );
}
