import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Hex } from "effect/encoding";
import * as Sha256 from "./Sha256.js";

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));
const Cut = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 400 }));

const webCrypto = (bytes: Uint8Array) =>
    Effect.promise(() => crypto.subtle.digest("SHA-256", bytes.slice())).pipe(
        Effect.map((digest) => `sha256:${Hex.encode(new Uint8Array(digest))}`)
    );

describe("Sha256", () => {
    it("matches the standard test vectors", () => {
        assert.strictEqual(
            Sha256.digestOf(new Uint8Array()),
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert.strictEqual(
            Sha256.digestOf(new TextEncoder().encode("abc")),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    });

    it.effect.prop(
        "agrees with WebCrypto however the input is split into updates",
        [Schema.Array(Byte), Schema.Array(Cut)],
        ([values, cuts]) =>
            Effect.gen(function* () {
                // Repeat the input so that it spans several 64-byte blocks.
                const bytes = Uint8Array.from([...values, ...values, ...values, ...values]);
                const hasher = Sha256.make();
                let offset = 0;
                for (const cut of [...cuts].sort((a, b) => a - b)) {
                    const end = Math.min(cut, bytes.length);
                    if (end < offset) continue;
                    hasher.update(bytes.subarray(offset, end));
                    offset = end;
                }
                hasher.update(bytes.subarray(offset));
                assert.strictEqual(hasher.digestString(), yield* webCrypto(bytes));
            })
    );
});
