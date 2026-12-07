import { defineConfig } from "vite-plus";

export default defineConfig({
    run: {
        tasks: {
            check: { command: "vp check", dependsOn: [{ task: "build", from: ["dependencies"] }] },
            // Nothing to test beyond the check; this puts it in the root `vp run -r test`.
            test: { command: [], dependsOn: ["check"] },
            // Deploys the stack to the Cloudflare account that serves partystack.dev. In CI, Alchemy
            // authenticates with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, which the Publish
            // workflow passes. Elsewhere it uses the `party-stack` Alchemy profile, never your
            // default one, which may belong to another account; create it once with
            // `alchemy profile create party-stack`. `--yes` lets a first run create Alchemy's state
            // store in the account.
            // After the root ci task, which checks and builds every package (see the root deploy).
            deploy: {
                command: "alchemy deploy alchemy.run.ts --stage production --profile party-stack --yes",
                dependsOn: ["@party-stack/monorepo#ci"],
                cache: false,
            },
        },
    },
});
