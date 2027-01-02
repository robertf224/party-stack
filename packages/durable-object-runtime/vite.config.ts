import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineLibraryConfig, type LibraryConfig } from "@party-stack/build-config";
import { withEffect } from "@party-stack/build-config/mixins/effect";

export default defineLibraryConfig(
    withEffect({
        run: {
            tasks: {
                test: {
                    // `vp exec` steps are never cached, so run the scripts with node and Vitest
                    // through `vp test`.
                    command:
                        "node scripts/prepare-test-worker.mjs && WRANGLER_WRITE_LOGS=0 vp test && node scripts/verify-worker-bundle.mjs",
                },
            },
        },

        test: {
            include: ["test/**/*.test.ts"],
            // workerd also reports ctx.abort to its runner. Only the intentional
            // crash-test resets are expected; RPC rejection and durable recovery are asserted.
            onUnhandledError: (error) => {
                if (
                    "durableObjectReset" in error &&
                    error.durableObjectReset === true &&
                    (error.message === "Intentional crash after R2 write" ||
                        error.message === "Intentional crash during scoped read" ||
                        error.message === "Intentional crash during a connection watch")
                )
                    return false;
            },
            // workerd cannot read Vitest 5.0.4's host module-cache files yet.
            // https://github.com/cloudflare/workers-sdk/pull/16163
            fsModuleCache: false,
        },
        // Keep the Cloudflare/Vitest plugin type at the shared Vite config boundary;
        // comparing both recursive config types can exceed TypeScript's depth limit.
        plugins: [
            cloudflareTest({
                miniflare: {
                    textBlobBindings: {
                        CONNECTION_GRAPH: "./temp/upstream.graph",
                        SALESFORCE_GRAPH: "./temp/salesforce.graph",
                        SALESFORCE_ADAPTER: "./temp/salesforce-adapter.graph",
                    },
                },
                wrangler: {
                    configPath: "./wrangler.jsonc",
                },
            }),
        ] as LibraryConfig["plugins"],
    })
);
