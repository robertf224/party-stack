import { cloudflare } from "@cloudflare/vite-plugin";
import { withEffect } from "@party-stack/build-config/mixins/effect";
import { defineAppConfig } from "@party-stack/tanstack-start-build-config";
import { fumadocsMdx } from "fumadocs-mdx/vite";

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
                // A Workers Preview for the pull request, shown in its preview comment.
                "deploy-preview": {
                    command: "vpx scripts/deploy-preview.ts",
                    dependsOn: ["test"],
                    cache: false,
                },
            },
        },
        test: { passWithNoTests: true },
    })
);
