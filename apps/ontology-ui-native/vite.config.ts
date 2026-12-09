import { defineConfig } from "vite-plus";

// An Expo app: Metro bundles it, so Vite+ only checks it. Run it with `vp run @party-stack/ontology-ui-native#ios`.
export default defineConfig({
    run: {
        tasks: {
            check: {
                command: "vp check",
                dependsOn: [{ task: "build", from: ["dependencies", "devDependencies"] }],
            },
            test: { command: [], dependsOn: ["check"] },
            ios: {
                command: "expo start --ios",
                dependsOn: [{ task: "build", from: ["dependencies", "devDependencies"] }],
                cache: false,
            },
        },
    },
});
