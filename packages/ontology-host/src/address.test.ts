import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { makeAddressMatcher } from "./address.js";

it.effect("canonical aliases and overlapping patterns retain exactly one owner", () =>
    Effect.gen(function* () {
        const match = yield* makeAddressMatcher({
            "files/*path": "path",
            "files/:id": "file",
            "files/admin": "privileged",
        });
        expect(yield* match("files/%61dmin")).toEqual(yield* match("files/admin"));
        expect(yield* match("/files/a%2fb/")).toEqual({
            key: "files/a%2Fb",
            factory: "file",
            params: { id: "a/b" },
        });
        const multiple = yield* match("files/a/b");
        expect(multiple).toEqual({ key: "files/a/b", factory: "path", params: { path: "a/b" } });
        expect(yield* match(multiple!.key)).toEqual(multiple);
        expect(yield* Effect.isFailure(match("files/%xx"))).toBe(true);
        // Existing installations with only a wildcard keep the folded partition name.
        const simple = yield* makeAddressMatcher({ "files/*path": "path" });
        expect((yield* simple("files/a/b"))?.key).toBe("files/a%2Fb");
    })
);

it.effect.prop(
    "encoded document identifiers never cross route boundaries when reopened by persistent key",
    [
        Schema.Array(Schema.Literals(["a", "b", "0", " ", "/", "%", "?", "é", "💫", "+"])).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(12)
        ),
    ],
    ([chars]) =>
        Effect.gen(function* () {
            const id = chars.join("");
            const match = yield* makeAddressMatcher({ "docs/:id": 1, "docs/*longerName": 2 });
            const first = yield* match("docs/" + encodeURIComponent(id));
            expect(first?.params).toEqual({ id });
            expect(first?.factory).toBe(1);
            expect(yield* match(first!.key)).toEqual(first);
        })
);
