import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import * as Comment from "./Comment.js";

const targets = [
    { id: "studio", label: "Studio" },
    { id: "mobile", label: "Mobile" },
];

describe("Comment state", () => {
    it("starts with each target pending, in order", () => {
        const state = Comment.start(Comment.empty, "aaaaaaa1", targets);
        expect(state.previews.map(({ id, status }) => [id, status])).toEqual([
            ["studio", "pending"],
            ["mobile", "pending"],
        ]);
    });

    it("keeps a target's last preview until the new run reports", () => {
        let state = Comment.start(Comment.empty, "aaaaaaa1", targets);
        state = Comment.report(state, "studio", "aaaaaaa1", { status: "ready", url: "https://one.example" });
        state = Comment.start(state, "bbbbbbb2", targets);
        expect(state.previews[0]).toMatchObject({
            status: "ready",
            url: "https://one.example",
            commit: "aaaaaaa1",
        });
        expect(Comment.render(state)).toContain("from aaaaaaa");
    });

    it("keeps the last link while a preview rebuilds, and moves it to earlier once replaced", () => {
        let state = Comment.report(Comment.start(Comment.empty, "a1", targets), "studio", "a1", {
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
        let state = Comment.start(Comment.empty, "a1", targets);
        for (const commit of ["a1", "b2", "c3"]) {
            state = Comment.report(state, "studio", commit, { status: "ready", url: "https://same.example" });
        }
        expect(state.earlier).toEqual([]);
    });

    it("keeps at most the last earlierLimit earlier previews, newest first", () => {
        let state = Comment.start(Comment.empty, "c0", targets);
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
        let state = Comment.start(Comment.empty, "a1", targets);
        state = Comment.report(state, "studio", "a1", { status: "building" });
        state = Comment.report(state, "mobile", "a1", { status: "ready", url: "https://m.example" });
        state = Comment.finish(state, "https://ci.example/run/1");
        expect(state.previews.map(({ status }) => status)).toEqual(["failed", "ready"]);
        expect(state.previews[0]?.logUrl).toBe("https://ci.example/run/1");
    });

    it("adds a row for a deploy that start didn't list", () => {
        const state = Comment.report(Comment.start(Comment.empty, "a1", targets), "docs", "a1", {
            status: "building",
        });
        expect(state.previews.map(({ id }) => id)).toEqual(["studio", "mobile", "docs"]);
    });
});

describe("Comment rendering", () => {
    it("uses a QR image when one is given, and draws one from the link otherwise", () => {
        let state = Comment.start(Comment.empty, "a1", targets);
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
            Comment.start(Comment.empty, "a1", [{ id: "x", label: "<script>" }]),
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
});
