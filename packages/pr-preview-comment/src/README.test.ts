import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Comment from "./Comment.js";

/** The comment the README shows, quoted and without the parts GitHub hides. */
const readmeExample = (): string => {
    const head = "4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
    const before = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807";
    let state = Comment.start(Comment.empty, [
        { id: "web", label: "Web app" },
        { id: "api", label: "API" },
        { id: "docs", label: "Docs" },
    ]);
    state = Comment.report(state, "web", before, { status: "ready", url: "https://pr-42-web.acme.dev" });
    state = Comment.report(state, "api", before, { status: "ready", url: "https://pr-42-api.acme.dev" });
    state = Comment.report(state, "docs", before, { status: "ready", url: "https://pr-42-docs.acme.dev" });
    state = Comment.report(state, "web", head, { status: "ready", url: "https://pr-42-web-2.acme.dev" });
    state = Comment.report(state, "api", head, { status: "failed", error: "The upload was refused." });
    const body = Comment.render({
        ...state,
        commit: head,
        repositoryUrl: "https://github.com/acme/app",
        runUrl: "https://github.com/acme/app/actions/runs/123",
    });
    return body
        .split("\n")
        .filter((line) => !line.startsWith("<!--"))
        .join("\n")
        .trim()
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
};

describe("README", () => {
    it("shows what the comment looks like now", () => {
        const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
        expect(readme).toContain(readmeExample());
    });
});
