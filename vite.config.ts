import { defineConfig } from "vite-plus";

export default defineConfig({
    run: {
        cache: {
            // Remote task cache shared by CI jobs (https://viteplus.dev/guide/remote-caching), declared in
            // apps/build-cache.
            // Reads are public and default to `read`; only the Publish workflow on main uploads, through
            // GitHub OIDC. Local runs leave it off: Vite+ does not share entries with developer machines yet.
            remote: process.env.CI ? { url: "https://build-cache.partystack.dev/projects/party-stack" } : {},
        },
        tasks: {
            // Each package test runner also spawns workers; avoid oversubscribing shared CI runners.
            test: { command: process.env.CI ? "vp run --concurrency-limit 2 -r test" : "vp run -r test" },
            "check-versions": {
                command: "syncpack lint",
                // Only manifests and Syncpack configuration affect version consistency.
                cache: {
                    input: [
                        ".syncpackrc.json",
                        "package.json",
                        "pnpm-workspace.yaml",
                        "pnpm-lock.yaml",
                        "{packages,apps,old}/*/package.json",
                    ],
                },
            },
            // The targets to build for napi-rs packages, as a GitHub Actions matrix. The native
            // workflow passes --all for pull requests, and --output "$GITHUB_OUTPUT".
            "native-matrix": { command: "napi-packages github-matrix", cache: false },
            // Tests napi packages and their dependents on this machine; the native workflow runs it
            // on each platform it can.
            "native-test": { command: "napi-packages test", cache: false },
            // Package check tasks already run formatting through vp check.
            "check-format": { command: "vp fmt --check . '!{packages,apps,old}/**'" },
            ci: { command: [], dependsOn: ["test", "check-versions", "check-format"] },
            // Each app deploys after its own checks and tests, concurrently. The Publish workflow runs
            // ci as an earlier step, so these deploy only after everything passes and reuse its
            // builds. ci tests through a nested `vp run -r test`, so running it in the same
            // `vp run` would build apps twice at once.
            deploy: {
                command: [],
                dependsOn: ["@party-stack/website#deploy", "@party-stack/build-cache#deploy"],
            },
            // Runs tasks only where a change since the base commit reaches: `vp run affected deploy`.
            // The workspace's own build of @party-stack/vite-plus-affected, since pnpm links a
            // workspace package's binary before it is built.
            affected: {
                command: "node packages/vite-plus-affected/lib/bin.js",
                dependsOn: ["@party-stack/vite-plus-affected#build"],
                cache: false,
            },
            // A pull request's preview comment, around each affected app's deploy-preview task. start
            // lists the affected apps that have one, so a change that affects none gets no comment;
            // finish marks a preview still building as failed. Both use the workspace's own builds.
            "start-preview-comment": {
                command:
                    "apps=$(node packages/vite-plus-affected/lib/bin.js --list deploy-preview) && node packages/pr-preview-comment/lib/bin.js start $apps",
                dependsOn: ["@party-stack/pr-preview-comment#build", "@party-stack/vite-plus-affected#build"],
                cache: false,
            },
            "finish-preview-comment": {
                command: "node packages/pr-preview-comment/lib/bin.js finish",
                dependsOn: ["@party-stack/pr-preview-comment#build"],
                cache: false,
            },
            // Reserves each public package's name on npm and gives it a trusted publisher for the
            // Publish workflow. It needs a maintainer's npm login and 2FA, so people run it, not CI.
            "npm-trusted-publishing-setup": {
                command:
                    "node packages/npm-trusted-publishing/lib/bin.js setup --repository robertf224/party-stack --workflow publish.yml",
                dependsOn: ["@party-stack/npm-trusted-publishing#build"],
                cache: false,
            },
            // The Publish workflow's check, before publishing, that npm will accept each package with a
            // version to publish through trusted publishing.
            "npm-trusted-publishing-check": {
                command:
                    "node packages/npm-trusted-publishing/lib/bin.js check --setup-command 'vp run npm-trusted-publishing-setup'",
                dependsOn: ["@party-stack/npm-trusted-publishing#build"],
                cache: false,
            },
        },
    },
    lint: {
        plugins: ["typescript", "react", "unicorn", "oxc", "vitest", "jsx-a11y"],
        options: { typeAware: true, typeCheck: true },
        rules: {
            "vitest/require-mock-type-parameters": "off",
            "vitest/expect-expect": "off",
            "vitest/valid-expect": ["warn", { maxArgs: 2 }],
        },
        ignorePatterns: [
            // TanStack owns this generated output.
            // https://tanstack.com/router/latest/docs/installation/with-vite#ignoring-the-generated-route-tree-file
            "**/routeTree.gen.ts",
        ],
    },
    fmt: {
        printWidth: 110,
        trailingComma: "es5",
        tabWidth: 4,
        sortTailwindcss: {},
        ignorePatterns: [
            // TanStack owns this generated output; regeneration would undo our formatting.
            // https://tanstack.com/router/latest/docs/installation/with-vite#ignoring-the-generated-route-tree-file
            "**/routeTree.gen.ts",
        ],
        overrides: [
            {
                // Design notes quote code fragments, such as a bare `yield*`, that do not parse
                // as TypeScript on their own. Formatting would rewrite them as `yield *`.
                files: ["specs/**/*.md"],
                options: { embeddedLanguageFormatting: "off" },
            },
        ],
        sortImports: {
            groups: [
                "value-builtin",
                "value-external",
                "value-internal",
                "value-parent",
                "value-sibling",
                "value-index",
                "type-import",
                "unknown",
            ],
            newlinesBetween: false,
        },
    },
    staged: {
        "*": "vp check --fix",
    },
});
