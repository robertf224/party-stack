import { defineAppConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineAppConfig(
    withEffect({
        build: { outDir: "dist/client" },
        ssr: { external: true },
        run: {
            tasks: {
                build: {
                    command:
                        "vp build && node scripts/package.mjs && vp build --ssr src/serve.ts --outDir dist/server",
                },
                dev: { command: "node dist/server/serve.js", dependsOn: ["build"] },
                deadlines: { command: "node scripts/deadlines.mjs", dependsOn: ["build"], cache: false },
                e2e: { command: "node scripts/browser.mjs", dependsOn: ["build"], cache: false },
            },
        },
    })
);
