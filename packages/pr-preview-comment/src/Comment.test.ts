import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import * as Comment from "./Comment.js";

const targets = [
    { id: "studio", label: "Studio" },
    { id: "mobile", label: "Mobile" },
];

describe("Comment state", () => {
    it("starts with each target pending, in order", () => {
        const state = Comment.start(Comment.empty, targets);
        expect(state.previews.map(({ id, status }) => [id, status])).toEqual([
            ["studio", "pending"],
            ["mobile", "pending"],
        ]);
    });

    it("adds targets after the ones already listed, so deploys can each list themselves", () => {
        let state = Comment.start(Comment.empty, [{ id: "mobile", label: "Mobile" }]);
        state = Comment.start(state, [{ id: "studio", label: "Studio" }]);
        state = Comment.start(state, [{ id: "mobile", label: "Mobile app" }]);
        expect(state.previews.map(({ id, label }) => [id, label])).toEqual([
            ["mobile", "Mobile app"],
            ["studio", "Studio"],
        ]);
    });

    it("keeps a target's last preview until the new run reports", () => {
        let state = Comment.start(Comment.empty, targets);
        state = Comment.report(state, "studio", "aaaaaaa1", { status: "ready", url: "https://one.example" });
        state = Comment.start(state, targets);
        expect(state.previews[0]).toMatchObject({
            status: "ready",
            url: "https://one.example",
            commit: "aaaaaaa1",
        });
        expect(Comment.render({ ...state, commit: "bbbbbbb2" })).toContain("from <code>aaaaaaa</code>");
    });

    it("keeps the last link while a preview rebuilds, and moves it to earlier once replaced", () => {
        let state = Comment.report(Comment.start(Comment.empty, targets), "studio", "a1", {
            status: "ready",
            url: "https://one.example",
        });
        state = Comment.report(state, "studio", "b2", { status: "building" });
        expect(state.previews[0]).toMatchObject({ status: "building", url: "https://one.example" });
        state = Comment.report(state, "studio", "b2", { status: "ready", url: "https://two.example" });
        expect(state.previews[0]).toMatchObject({
            status: "ready",
            url: "https://two.example",
            commit: "b2",
        });
        expect(state.earlier).toEqual([
            { id: "studio", label: "Studio", commit: "a1", url: "https://one.example" },
        ]);
    });

    it("doesn't repeat a preview that keeps its link across commits", () => {
        let state = Comment.start(Comment.empty, targets);
        for (const commit of ["a1", "b2", "c3"]) {
            state = Comment.report(state, "studio", commit, { status: "ready", url: "https://same.example" });
        }
        expect(state.earlier).toEqual([]);
    });

    it("keeps at most the last earlierLimit earlier previews, newest first", () => {
        let state = Comment.start(Comment.empty, targets);
        for (let i = 0; i <= Comment.earlierLimit + 5; i++) {
            state = Comment.report(state, "studio", `c${i}`, {
                status: "ready",
                url: `https://${i}.example`,
            });
        }
        expect(state.earlier).toHaveLength(Comment.earlierLimit);
        expect(state.earlier[0]?.commit).toBe(`c${Comment.earlierLimit + 4}`);
    });

    it("fails whatever is still building when the run finishes", () => {
        let state = Comment.start(Comment.empty, targets);
        state = Comment.report(state, "studio", "a1", { status: "building" });
        state = Comment.report(state, "mobile", "a1", { status: "ready", url: "https://m.example" });
        state = Comment.finish(state);
        expect(state.previews.map(({ status }) => status)).toEqual(["failed", "ready"]);
        expect(state.previews[0]?.error).toBe("The deploy didn't finish.");
    });

    it("adds a row for a deploy that start didn't list", () => {
        const state = Comment.report(Comment.start(Comment.empty, targets), "docs", "a1", {
            status: "building",
        });
        expect(state.previews.map(({ id }) => id)).toEqual(["studio", "mobile", "docs"]);
    });
});

describe("Comment rendering", () => {
    it("uses a QR image when one is given, and draws one from the link otherwise", () => {
        let state = Comment.start(Comment.empty, targets);
        state = Comment.report(state, "studio", "a1", { status: "ready", url: "https://studio.example" });
        state = Comment.report(state, "mobile", "a1", {
            status: "ready",
            url: "https://mobile.example",
            qrImage: "https://qr.example/mobile.png",
        });
        const body = Comment.render(state);
        expect(body).toContain('<img src="https://qr.example/mobile.png"');
        expect(body.match(/<pre>/g)).toHaveLength(1);
    });

    it("escapes what deploys report", () => {
        const state = Comment.report(
            Comment.start(Comment.empty, [{ id: "x", label: "<script>" }]),
            "x",
            "a1",
            { status: "failed", error: 'bad "quote" & <tag>' }
        );
        const body = Comment.render(state);
        expect(body).not.toContain("<script>");
        expect(body).toContain("&lt;script&gt;");
        expect(body).toContain("bad &quot;quote&quot; &amp; &lt;tag&gt;");
    });

    it("isn't fooled by a comment that only mentions the marker", () => {
        expect(Comment.parse(`quoting ${Comment.marker} without state`)).toEqual(Option.none());
    });

    it.effect.prop("embeds the state so it reads back exactly", [Comment.State], ([state]) =>
        Effect.sync(() => {
            // JSON drops keys whose value is undefined, which mean the same as missing ones.
            const parsed = Comment.parse(Comment.render(state));
            assert.isTrue(Option.isSome(parsed));
            const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
            assert.deepStrictEqual(asJson(Option.getOrThrow(parsed)), asJson(state));
        })
    );

    it("puts the run under the heading, linking commits when it knows the repository", () => {
        let state = Comment.start(Comment.empty, targets);
        state = Comment.report(state, "studio", "abcdef123456", {
            status: "ready",
            url: "https://s.example",
        });
        const body = Comment.render({
            ...state,
            commit: "abcdef123456",
            repositoryUrl: "https://github.com/acme/app",
            runUrl: "https://github.com/acme/app/actions/runs/1",
        });
        expect(body).toContain(
            '### 🚀 Previews\n\n<sub><a href="https://github.com/acme/app/commit/abcdef123456"><code>abcdef1</code></a> · 🛠️ <a href="https://github.com/acme/app/actions/runs/1">Build logs</a></sub>'
        );
    });
});
