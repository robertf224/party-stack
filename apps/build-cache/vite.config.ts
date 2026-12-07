import { defineAppConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineAppConfig(
    withEffect({
        run: {
            tasks: {
                // Nothing to build ahead of time: Alchemy bundles the Worker when it deploys.
                build: { command: [] },
                // Deploys the stack to the Cloudflare account that serves partystack.dev. In CI, Alchemy
                // authenticates with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, which the Publish
                // workflow passes. Elsewhere it uses the `party-stack` Alchemy profile, never your
                // default one, which may belong to another account; create it once with
                // `alchemy profile create party-stack`. `--yes` lets a first run create Alchemy's state
                // store in the account.
                deploy: {
                    command: "alchemy deploy alchemy.run.ts --stage production --profile party-stack --yes",
                    dependsOn: ["test"],
                    cache: false,
                },
            },
        },
    })
);
