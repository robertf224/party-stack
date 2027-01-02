import { serveWebFile } from "@party-stack/web-apps/release";
import { Hono } from "hono";
import { readPackage } from "./artifact";
import { releaseIdPattern } from "./catalog";
import { packageFiles } from "./install";
import { releaseById, type Catalog } from "./model";
import type { OntologyReplica } from "@party-stack/ontology";

// The catalog is public and releases are append-only. Resolve the mutable
// URL once. All relative subresources then point into the same revision.
export function publicApps(view: OntologyReplica<Catalog>) {
    const lookup = async (id: string, signal: AbortSignal) => {
        if (!releaseIdPattern.test(id)) return;
        const [release] = await view.query(releaseById, { inputs: { id }, signal });
        if (!release || !release.assetIds.length) return;
        return release;
    };
    return new Hono()
        .get("/:id", async (c) => {
            const release = await lookup(c.req.param("id"), c.req.raw.signal);
            if (!release) return c.notFound();
            c.header("Cache-Control", "no-cache");
            return c.redirect(c.req.path + "/" + release.sha256 + "/index.html", 307);
        })
        .get("/:id/:revision/:path", async (c) => {
            const { id, revision, path } = c.req.param();
            const { signal } = c.req.raw;
            const release = await lookup(id, signal);
            if (!release || release.sha256 !== revision) return c.notFound();
            const { main } = await readPackage(
                release,
                await view.attachments.blob(release.artifact, { signal })
            );
            if (main.kind !== "web") return c.notFound();
            const file = main.files.find((file) => file.path === path);
            if (!file) return c.notFound();
            return serveWebFile(c.req.raw, file, packageFiles(view, release.app, false, signal), {
                publicImmutable: true,
            });
        });
}
