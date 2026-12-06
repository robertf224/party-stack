import { defineConfig } from "vite-plus";

const crate = "party-stack-gitoxide";
const workspace = (pattern: string) => ({ pattern, base: "workspace" as const });
// Rust sources only: Cargo's target directory and registry must not become task inputs.
const rustInputs = [
    "Cargo.toml",
    "build.rs",
    "src/**",
    "package.json",
    workspace("Cargo.toml"),
    workspace("Cargo.lock"),
    workspace("rust-toolchain.toml"),
];

export default defineConfig({
    run: {
        tasks: {
            check: {
                command: `vp check && cargo fmt -p ${crate} --check && cargo clippy -p ${crate} --locked -- -D warnings`,
                cache: { input: [...rustInputs, "scripts/**", "*.ts"], output: [] },
            },
            build: {
                // Builds the binding for this machine into lib/.
                command: "napi build --platform --release --esm --no-const-enum --output-dir lib -- --locked",
                cache: { input: rustInputs, output: ["lib/**"] },
                dependsOn: ["check"],
            },
            // Release tasks, which the gitoxide bindings and Publish workflows call.
            "build-target": {
                command: "vpx scripts/build-target.ts",
                cache: { input: [...rustInputs, "scripts/**"], output: ["artifacts/**"] },
            },
            "release-status": { command: "vpx scripts/release-status.ts", cache: false },
            "publish-platforms": {
                command: "vpx scripts/publish-platforms.ts",
                cache: false,
            },
        },
    },
});
