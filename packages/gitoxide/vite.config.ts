import { defineConfig } from "vite-plus";

// Rust sources only: Cargo's own target directory and registry must not become task inputs.
const rustInputs = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "build.rs", "src/**"];

export default defineConfig({
    run: {
        tasks: {
            check: {
                command: "vp check && cargo fmt --check && cargo clippy --locked -- -D warnings",
                cache: { input: [...rustInputs, "*.{json,ts}"], output: [] },
            },
            build: {
                // Builds the binding for this machine only. The Publish workflow builds every target.
                command: "napi build --platform --release --esm --no-const-enum --output-dir lib -- --locked",
                cache: { input: [...rustInputs, "package.json"], output: ["lib/**"] },
                dependsOn: ["check"],
            },
        },
    },
});
