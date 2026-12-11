import { defineAppConfig } from "@party-stack/build-config";
import react from "@vitejs/plugin-react";
import { lazyPlugins } from "vite-plus";

export default defineAppConfig({
    plugins: lazyPlugins(() => [react()]),
    server: { port: 5188 },
    test: { environment: "node", testTimeout: 120_000 },
});
