import { defineConfig } from "vite-plus";

export default defineConfig({
    run: {
        cache: {
            // Experimental remote task cache shared by CI jobs (https://viteplus.dev/guide/remote-caching).
            // Reads are public and default to `read`; only the Publish workflow on main uploads, through
            // GitHub OIDC. Local runs leave it off: Vite+ does not share entries with developer machines yet.
            remote: process.env.CI ? { url: "https://cache.partystack.dev/projects/party-stack" } : {},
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
            // Formats and lints every crate in the Cargo workspace.
            "check-rust": {
                command: "cargo fmt --all --check && cargo clippy --workspace --locked -- -D warnings",
                cache: {
                    input: [
                        "Cargo.toml",
                        "Cargo.lock",
                        "rust-toolchain.toml",
                        "{packages,crates}/*/{Cargo.toml,build.rs}",
                        "{packages,crates}/*/src/**/*.rs",
                    ],
                    output: [],
                },
            },
            // Package check tasks already run formatting through vp check.
            "check-format": { command: "vp fmt --check . '!{packages,apps,old}/**'" },
            ci: { command: [], dependsOn: ["test", "check-versions", "check-format", "check-rust"] },
            // Runs on pushes to main: deploy only after the whole CI graph passes.
            deploy: { command: "vp run @party-stack/website#deploy", dependsOn: ["ci"], cache: false },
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
