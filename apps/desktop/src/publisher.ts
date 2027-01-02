import { implementation } from "@party-stack/ontology/module";
import { unpackWebApp } from "@party-stack/web-apps/archive";
import { webAppDocument, webDigest } from "@party-stack/web-apps/release";
import { assetId, catalog } from "./catalog";
import { indexFiles } from "./parts";

// The uploader commits an immutable ZIP first. Expansion and hashing can be
// retried without holding a transaction open or publishing a partial version.
export default implementation(catalog, {
    actionTypes: {
        publishWeb: {
            mode: "effect",
            run: async ({ id }, ctx) => {
                const input = await ctx.transaction((tx) => tx.get("Upload", id));
                if (
                    !input?.archive ||
                    !input.app ||
                    !input.version ||
                    input.version < 1 ||
                    !/^[a-z][a-z0-9-]{0,63}$/.test(input.app) ||
                    input.contract === undefined
                )
                    throw new Error("Invalid publication.");
                const { app, version, contract, archive } = input;
                const revision = app + "@" + version;
                const files = await unpackWebApp(await ctx.attachments.blob(archive));
                // Reject a broken launch document before the release is visible.
                await webAppDocument(files, (file) => Promise.resolve(file.body));
                const indexed = await indexFiles(files);
                const payload = { ...(contract && { contract }), files: indexed.files };
                const bodies = indexed.bodies;
                const manifest = new Blob(
                    [
                        JSON.stringify({
                            app,
                            version,
                            main: [{ runtime: "web/3", payload }],
                            open: [],
                            groups: [],
                            pins: [],
                            views: {},
                            accent: "violet",
                        }),
                    ],
                    { type: "application/json" }
                );
                const sha256 = await webDigest(await manifest.arrayBuffer());
                const assetIds = Array.from(bodies.keys(), (hash) => assetId(app, hash));
                const known = await ctx.transaction(async (tx) => {
                    const previous = await tx.get("Release", revision);
                    if (previous) {
                        if (previous.sha256 !== sha256) throw new Error("Published versions are immutable.");
                        return;
                    }
                    const present = new Set<string>();
                    for (const key of assetIds) if (await tx.get("Asset", key)) present.add(key);
                    return present;
                });
                if (!known) return sha256;

                const pending = new Map<string, Awaited<ReturnType<typeof ctx.attachments.create>>>();
                for (const [hash, body] of bodies) {
                    const key = assetId(app, hash);
                    if (!known.has(key)) pending.set(key, await ctx.attachments.create(body));
                }
                const artifact = await ctx.attachments.create(manifest);
                await ctx.transaction(async (tx) => {
                    const previous = await tx.get("Release", revision);
                    if (previous) {
                        if (previous.sha256 !== sha256) throw new Error("Published versions are immutable.");
                        return;
                    }
                    // Concurrent publishes may have supplied some of the same
                    // assets. Keep the first handle and let unused uploads expire.
                    const records = [];
                    for (const key of assetIds) {
                        if (await tx.get("Asset", key)) continue;
                        const content = pending.get(key);
                        if (!content) throw new Error("An existing asset disappeared.");
                        records.push({ id: key, content });
                    }
                    for (const asset of records) await tx.put("Asset", asset);
                    await tx.put("Release", { id: revision, app, version, sha256, artifact, assetIds });
                });
                return sha256;
            },
        },
    },
});
