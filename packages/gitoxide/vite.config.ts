import { defineConfig } from "vite-plus";

const workspace = (pattern: string) => ({ pattern, base: "workspace" as const });

export default defineConfig({
    run: {
        tasks: {
            // The root check-rust task formats and lints every crate.
            check: { command: "vp check" },
            build: {
                // Builds the binding for this machine only. The gitoxide bindings workflow builds every target.
                command: "napi build --platform --release --esm --no-const-enum --output-dir lib -- --locked",
                // Rust sources only: Cargo's target directory and registry must not become task inputs.
                cache: {
                    input: [
                        "Cargo.toml",
                        "build.rs",
                        "src/**",
                        "package.json",
                        workspace("Cargo.toml"),
                        workspace("Cargo.lock"),
                        workspace("rust-toolchain.toml"),
                    ],
                    output: ["lib/**"],
                },
                dependsOn: ["check"],
            },
        },
    },
});
