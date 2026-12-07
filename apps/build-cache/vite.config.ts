import { defineConfig } from "vite-plus";

export default defineConfig({
    run: {
        tasks: {
            check: { command: "vp check", dependsOn: [{ task: "build", from: ["dependencies"] }] },
            // Deploys the stack to the Cloudflare account that serves partystack.dev, the website's
            // (apps/website/cloudflare.config.ts). In CI, Alchemy authenticates with
            // CLOUDFLARE_API_TOKEN; elsewhere, with its Cloudflare login. `--yes` lets a first run
            // create Alchemy's state store in the account.
            deploy: {
                command:
                    "CLOUDFLARE_ACCOUNT_ID=4428346efc447c5907bda8bbb7140ca7 alchemy deploy alchemy.run.ts --stage production --yes",
                // Only after the workspace's whole CI graph passes.
                dependsOn: ["check", "@party-stack/monorepo#ci"],
                cache: false,
            },
        },
    },
});
