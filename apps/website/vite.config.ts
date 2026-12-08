import { cloudflare } from "@cloudflare/vite-plugin";
import { withEffect } from "@party-stack/build-config/mixins/effect";
import { defineAppConfig } from "@party-stack/tanstack-start-build-config";
import { fumadocsMdx } from "fumadocs-mdx/vite";

const previewComment = "node ../../packages/pr-preview-comment/lib/bin.js";

export default defineAppConfig(
    withEffect({
        plugins: [!process.env.VITEST && cloudflare(), fumadocsMdx()],
        server: { port: 4000 },
        run: {
            tasks: {
                deploy: {
                    command: "cf deploy --prebuilt --mode production",
                    dependsOn: ["test"],
                    cache: false,
                },
                // Lists the site in the pull request's preview comment as soon as its preview starts,
                // before the site builds. These run the workspace's own build of pr-preview-comment,
                // since pnpm links a workspace package's binary only once it is built, and CI installs first.
                "start-preview-comment": {
                    command: `${previewComment} start 'website=Docs site'`,
                    dependsOn: ["@party-stack/pr-preview-comment#build"],
                    cache: false,
                },
                // A Workers Preview for the pull request, shown in its preview comment.
                "deploy-preview": {
                    command: "vpx scripts/deploy-preview.ts",
                    dependsOn: ["test", "start-preview-comment"],
                    cache: false,
                },
                // Marks the preview failed if its deploy never finished. CI runs it even after a failure.
                "finish-preview-comment": {
                    command: `${previewComment} finish`,
                    dependsOn: ["@party-stack/pr-preview-comment#build"],
                    cache: false,
                },
            },
        },
        test: { passWithNoTests: true },
    })
);
