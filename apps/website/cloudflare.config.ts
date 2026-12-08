import { defineConfig } from "cf/config";

export default defineConfig({
    accountId: "4428346efc447c5907bda8bbb7140ca7",
    worker: {
        name: "party-stack-website",
        compatibilityDate: "2026-11-10",
        compatibilityFlags: ["nodejs_compat"],
        entrypoint: "@tanstack/react-start/server-entry",
        observability: { enabled: true },
        domains: ["partystack.dev"],
        // Gives each pull request's Workers Preview a workers.dev URL; production stays on the domain.
        previewUrls: true,
    },
});
